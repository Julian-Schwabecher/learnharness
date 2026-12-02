'use strict';
// Topic status and the six readiness dimensions. No single percentage: low evidence is said, not hidden.
//
// Adapted from lukemxlr/learnharness (AGPL-3.0-only): src/core/learner/status.ts (deriveCompetencyState),
// src/core/goals/readiness.ts (computeExamReadiness) and src/core/goals/dag.ts (pickNextRoadmapNode).
// Difference: the fork derives status from its "learner memory" competencies. Here a roadmap topic is its own unit and its
// evidence is this plugin's log (rubric-graded mock-exam tasks the learner applied) plus whatever practice records an
// optional material provider reports for the topic.
const { DAY_MS, HOUR_MS, daysUntil } = require('./util.cjs');
const { validateRoadmapDag } = require('./dag.cjs');

const SETTINGS = Object.freeze({
  consolidationMinGapHours: 24,
  provisionalRefreshDays: 4,
  consolidatedRefreshDays: 12,
  examSprintDays: 3,
  examSprintRefreshDays: 2,
});

/**
 * Evidence entry (one rubric-graded exam task, or one practice record from a provider):
 * { id, at, nodeId, source: 'mock_exam' | 'practice', outcome: 'solved' | 'solved_with_hints' | 'partial' | 'incorrect',
 *   score: 0..1, independent: boolean (no hints, no help), manual?: boolean (score adjusted by the learner), excluded?: boolean }
 */
const ratioOutcome = (ratio) => (ratio >= 0.85 ? 'solved' : ratio >= 0.4 ? 'partial' : 'incorrect');

const isIndependentProof = (e) => !e.excluded && !e.manual && e.independent && e.outcome === 'solved' && (e.score ?? 1) >= 0.85;
const isSetback = (e) => !e.excluded && (e.outcome === 'incorrect' || (e.outcome === 'partial' && (e.score ?? 0) < 0.6));
const isHinted = (e) => !e.excluded && (e.outcome === 'solved_with_hints' || (!e.independent && !e.manual));

/** Proofs where each counted one is at least `minGapHours` after the previously counted one. */
function countSpacedProofs(proofs, minGapHours) {
  const sorted = [...proofs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const gap = Math.max(1, minGapHours) * HOUR_MS;
  let count = 0;
  let last = -Infinity;
  let lastAt;
  for (const e of sorted) {
    const t = Date.parse(e.at);
    if (!Number.isFinite(t)) continue;
    lastAt = e.at;
    if (count === 0 || t - last >= gap) {
      count++;
      last = t;
    }
  }
  return { count, lastProofAt: lastAt };
}

/**
 * One topic's state. `status` and `dueState` are orthogonal: a confident topic can still be due for a refresh.
 * Confident needs two unassisted solved proofs at least 24 h apart after the latest setback, no open mistake, and
 * a latest result that was not hinted. A hinted solve plus one later unassisted solve is "getting there", never confident.
 */
function deriveNodeState(evidence, { openMistakes = 0, now = new Date(), examDays = null, settings = SETTINGS } = {}) {
  const active = evidence.filter((e) => !e.excluded).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const nowMs = now.getTime();
  const last = active.at(-1);
  if (active.length === 0 && openMistakes === 0) {
    return { status: 'untested', dueState: 'none', independentProofCount: 0, totalEvidence: 0, openMistakes: 0, explanation: 'Not practised yet.' };
  }
  let lastSetbackMs = -Infinity;
  for (const e of active) if (isSetback(e)) lastSetbackMs = Math.max(lastSetbackMs, Date.parse(e.at));
  const proofs = active.filter((e) => isIndependentProof(e) && Date.parse(e.at) > lastSetbackMs);
  const { count, lastProofAt } = countSpacedProofs(proofs, settings.consolidationMinGapHours);
  const latestSetback = last ? isSetback(last) : false;
  const latestHinted = last ? isHinted(last) : false;

  let status;
  let explanation;
  if (openMistakes > 0 || latestSetback) {
    status = 'watchpoint';
    explanation = openMistakes > 0
      ? `${openMistakes} open mistake${openMistakes === 1 ? '' : 's'} on this topic: solve one fresh problem without hints to clear.`
      : 'The latest attempt lost most of its points: try another one without hints.';
  } else if (count >= 2 && !latestHinted) {
    status = 'consolidated';
    explanation = `Solved without help ${count} times, at least ${settings.consolidationMinGapHours} h apart.`;
  } else if (count === 1 && !latestHinted) {
    status = 'provisional_independent';
    explanation = `Solved without help once (1 of 2). One more unassisted check after ${settings.consolidationMinGapHours} h makes it confident.`;
  } else {
    status = 'with_hints';
    explanation = 'Solved with hints, partly, or not yet without help: try a fresh problem on your own.';
  }

  let dueState = 'none';
  let dueReason;
  let nextDueAt;
  if (openMistakes > 0 || latestSetback || latestHinted || (status === 'with_hints' && count === 0)) {
    dueState = 'blind_retest_due';
    dueReason = openMistakes > 0 || latestSetback ? 'Check without hints that the earlier mistake is fixed.' : 'You had help last time: check a fresh version on your own.';
  } else if (lastProofAt) {
    const base = status === 'consolidated' ? settings.consolidatedRefreshDays : settings.provisionalRefreshDays;
    const inSprint = examDays !== null && examDays >= 0 && examDays <= settings.examSprintDays;
    const days = inSprint ? Math.min(base, settings.examSprintRefreshDays) : base;
    const dueAt = Date.parse(lastProofAt) + days * DAY_MS;
    nextDueAt = new Date(dueAt).toISOString();
    if (nowMs >= dueAt) {
      dueState = 'refresh_due';
      const elapsed = Math.max(1, Math.floor((nowMs - Date.parse(lastProofAt)) / DAY_MS));
      dueReason = inSprint ? `The exam is in ${examDays} day${examDays === 1 ? '' : 's'}: a quick review is worth it (${elapsed} d since the last check).` : `Last checked without help ${elapsed} day${elapsed === 1 ? '' : 's'} ago.`;
    }
  }
  return {
    status,
    dueState,
    ...(dueReason ? { dueReason } : {}),
    ...(nextDueAt ? { nextDueAt } : {}),
    independentProofCount: count,
    totalEvidence: active.length,
    openMistakes,
    ...(last ? { lastEvidenceAt: last.at } : {}),
    explanation,
  };
}

/** Required topics are the scope; optional ones only count when nothing is required. */
const scopeNodes = (exam) => {
  const required = exam.nodes.filter((n) => !n.optional);
  return required.length ? required : exam.nodes;
};

/** The single best next topic, with a reason in plain words. */
function pickNextNode(exam, stateById) {
  if (exam.nodes.length === 0) return { nodeId: null, reason: 'Build the study plan to get step-by-step recommendations.' };
  const v = validateRoadmapDag(exam.nodes);
  const byId = new Map(exam.nodes.map((n) => [n.id, n]));
  const ordered = (v.orderedNodeIds.length ? v.orderedNodeIds : exam.nodes.map((n) => n.id)).map((id) => byId.get(id)).filter(Boolean);
  const st = (n) => stateById.get(n.id) ?? { status: 'untested', dueState: 'none' };
  const solid = (id) => ['provisional_independent', 'consolidated'].includes(st(byId.get(id) ?? { id }).status);
  const ready = (n) => n.prerequisites.every(solid);
  for (const n of ordered) {
    if (n.optional) continue;
    if ((st(n).status === 'watchpoint' || st(n).dueState === 'blind_retest_due') && ready(n)) return { nodeId: n.id, reason: `"${n.title}" has an open weak spot: solve a fresh problem without hints next.` };
  }
  for (const n of ordered) if (!n.optional && st(n).dueState === 'refresh_due') return { nodeId: n.id, reason: `"${n.title}" is due for a quick review to keep it fresh.` };
  for (const n of ordered) {
    if (n.optional || !ready(n)) continue;
    if (st(n).status === 'with_hints') return { nodeId: n.id, reason: `You worked through "${n.title}" with hints: try it on your own next.` };
    if (st(n).status === 'untested') return { nodeId: n.id, reason: `Its prerequisites are in place: "${n.title}" is your next core topic.` };
  }
  for (const n of ordered) if (!n.optional && st(n).status === 'provisional_independent') return { nodeId: n.id, reason: `"${n.title}" is nearly confident: one more check without help locks it in.` };
  const rest = ordered.find((n) => st(n).status !== 'consolidated');
  if (rest) return { nodeId: rest.id, reason: rest.optional ? `Core topics are solid: "${rest.title}" is an optional stretch.` : `Continue with "${rest.title}".` };
  return { nodeId: ordered.at(-1)?.id ?? null, reason: 'Every topic is confident right now: take a timed mock exam.' };
}

/**
 * The six dimensions. `evidenceByNode`: Map nodeId -> evidence[]; `mistakesByNode`: Map nodeId -> [{id, topic, error}]
 * (open mistakes a provider reports); `sims`: this exam's simulations.
 */
function computeReadiness({ exam, evidenceByNode, mistakesByNode = new Map(), sims = [], now = new Date(), settings = SETTINGS }) {
  const days = exam.kind === 'exam' ? daysUntil(exam.examDate, now) : null;
  const nodes = scopeNodes(exam);
  const stateById = new Map();
  for (const n of exam.nodes) {
    stateById.set(n.id, deriveNodeState(evidenceByNode.get(n.id) ?? [], { openMistakes: (mistakesByNode.get(n.id) ?? []).length, now, examDays: days, settings }));
  }
  const counts = { untested: 0, watchpoint: 0, with_hints: 0, provisional_independent: 0, consolidated: 0 };
  const untestedTitles = [];
  let dueBlindRetests = 0;
  let dueRefreshChecks = 0;
  let upToDate = 0;
  let independentProofs = 0;
  let evidenceCount = 0;
  const weak = [];
  for (const n of nodes) {
    const s = stateById.get(n.id);
    counts[s.status]++;
    independentProofs += s.independentProofCount;
    evidenceCount += s.totalEvidence;
    if (s.status === 'untested') untestedTitles.push(n.title);
    if (s.status === 'watchpoint' && !(mistakesByNode.get(n.id) ?? []).length) weak.push(n.title);
    if (s.dueState === 'blind_retest_due') dueBlindRetests++;
    else if (s.dueState === 'refresh_due') dueRefreshChecks++;
    else if (s.status === 'provisional_independent' || s.status === 'consolidated') upToDate++;
  }
  const tested = nodes.length - counts.untested;
  const openMistakes = nodes.flatMap((n) => (mistakesByNode.get(n.id) ?? []).map((m) => `${n.title}: ${m.error || m.topic || m.id}`));
  const graded = sims.filter((s) => s.status === 'graded' && s.grading).sort((a, b) => Date.parse(b.grading.gradedAt) - Date.parse(a.grading.gradedAt));
  const latest = graded[0];
  const coverage = nodes.length ? tested / nodes.length : 0;
  let level;
  let reason;
  if (nodes.length === 0 || evidenceCount < 3 || coverage < 0.3) {
    level = 'low';
    reason = nodes.length === 0 ? 'Build the study plan first so progress can be tracked.' : `Only ${tested} of ${nodes.length} core topics have been checked so far.`;
  } else if (coverage < 0.75 || independentProofs < Math.max(2, Math.ceil(nodes.length * 0.5))) {
    level = 'moderate';
    reason = `${tested} of ${nodes.length} topics checked: more unassisted practice will make this picture stronger.`;
  } else {
    level = 'strong';
    reason = `Based on ${evidenceCount} checks across ${tested} of ${nodes.length} topics.`;
  }
  const next = pickNextNode(exam, stateById);
  const nextState = next.nodeId ? stateById.get(next.nodeId) : null;
  const nextMode = !nextState ? 'teach'
    : nextState.dueState === 'blind_retest_due' || nextState.status === 'watchpoint' || nextState.status === 'with_hints' ? 'blind_retest'
      : nextState.dueState === 'refresh_due' || nextState.status === 'provisional_independent' || nextState.status === 'consolidated' ? 'practice'
        : 'teach';
  return {
    examId: exam.id,
    daysRemaining: days,
    dimensions: {
      scopeCoverage: { tested, total: nodes.length, untestedTitles: untestedTitles.slice(0, 6) },
      independentMastery: { consolidated: counts.consolidated, provisional: counts.provisional_independent, withHints: counts.with_hints, watchpoint: counts.watchpoint, untested: counts.untested, total: nodes.length },
      activeWatchpoints: { count: openMistakes.length + weak.length, criticalTitles: [...openMistakes, ...weak].slice(0, 5) },
      retentionHealth: { dueBlindRetests, dueRefreshChecks, upToDate },
      examSimulationProof: {
        completedCount: graded.length,
        latestScoreRatio: latest ? latest.grading.provisionalRatio : null,
        lastSimAt: latest ? latest.grading.gradedAt : null,
        latestNeedsReviewCount: latest ? latest.grading.needsReviewCount : 0,
      },
      evidenceConfidence: { level, totalEvidenceCount: evidenceCount, independentProofs, reason },
    },
    statusCounts: counts,
    dueCounts: { blindRetest: dueBlindRetests, refresh: dueRefreshChecks },
    nextRecommendedNodeId: next.nodeId,
    nextRecommendedReason: next.reason,
    nextRecommendedMode: nextMode,
    topics: exam.nodes.map((n) => ({ nodeId: n.id, ...stateById.get(n.id) })),
  };
}

module.exports = { SETTINGS, ratioOutcome, isIndependentProof, isSetback, isHinted, countSpacedProofs, deriveNodeState, pickNextNode, computeReadiness, scopeNodes };
