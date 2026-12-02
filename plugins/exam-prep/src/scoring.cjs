'use strict';
// Points, grading totals, the spoiler gate, evidence from a graded exam, and the rules for which solved-paper pages are graded.
//
// Adapted from lukemxlr/learnharness (AGPL-3.0-only): src/core/contracts/exam-sim.ts (sanitizeExamSimulationForClient,
// GoodNotes page eligibility), src/core/exams-sim/scoring.ts (recalculateExamGrading, effectiveTaskPoints,
// buildEvidenceEntriesFromExamSim, buildUpdatedExamOverallFeedback).
const { half, newId, nowIso } = require('./util.cjs');
const { ratioOutcome } = require('./readiness.cjs');

/** At most this many solved-paper pages are shown to the grader; the rest are reported as not graded. */
const MAX_GRADED_PAGES = 24;

function clampPoints(value, maxPoints) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(maxPoints, half(value)));
}

const effectiveTaskPoints = (r) => clampPoints(typeof r.overridePoints === 'number' ? r.overridePoints : r.awardedPoints, r.maxPoints);

/** Totals, provisional ratio and review count, recomputed after grading, a clarification or an override. */
function recalculateExamGrading(tasks, taskResults, meta) {
  const byTask = new Map(taskResults.map((r) => [r.taskId, r]));
  const normalized = tasks.map((task) => {
    const existing = byTask.get(task.id);
    if (!existing) {
      return {
        taskId: task.id,
        maxPoints: task.maxPoints,
        awardedPoints: 0,
        errorSplit: { conceptual: 0, execution: 0, careless: 0, omitted: task.maxPoints },
        needsReview: true,
        uncertaintyReason: 'No grading output returned for this task.',
        criteria: (task.hiddenRubric ?? []).map((c) => ({ criterionId: c.id, description: c.description, maxPoints: c.maxPoints, awardedPoints: 0, status: 'missing', feedback: 'Not graded yet.' })),
        summaryFeedback: 'This task needs manual review.',
        missClass: 'structural',
        clarifications: [],
      };
    }
    const criteria = existing.criteria.map((c) => ({ ...c, awardedPoints: clampPoints(c.awardedPoints, c.maxPoints) }));
    const sum = criteria.reduce((s, c) => s + c.awardedPoints, 0);
    return {
      ...existing,
      maxPoints: task.maxPoints,
      awardedPoints: criteria.length ? clampPoints(sum, task.maxPoints) : clampPoints(existing.awardedPoints, task.maxPoints),
      criteria,
      overridePoints: typeof existing.overridePoints === 'number' ? clampPoints(existing.overridePoints, task.maxPoints) : undefined,
    };
  });
  const totalMaxPoints = normalized.reduce((s, r) => s + r.maxPoints, 0);
  const totalAwardedPoints = normalized.reduce((s, r) => s + effectiveTaskPoints(r), 0);
  return {
    gradedAt: meta.gradedAt,
    model: meta.model,
    totalMaxPoints,
    totalAwardedPoints,
    provisionalRatio: totalMaxPoints > 0 ? Math.round((totalAwardedPoints / totalMaxPoints) * 1000) / 1000 : 0,
    needsReviewCount: normalized.filter((r) => r.needsReview).length,
    taskResults: normalized,
    overallFeedback: meta.overallFeedback,
    ...(meta.appliedAt ? { appliedAt: meta.appliedAt } : {}),
    ...(meta.gradedPageStates ? { gradedPageStates: meta.gradedPageStates } : {}),
    ...(meta.gradedTaskPageStates ? { gradedTaskPageStates: meta.gradedTaskPageStates } : {}),
  };
}

/** Overall summary derived from the current task results, so a resolved task is never still warned about. */
function buildOverallFeedback(tasks, taskResults) {
  const byId = new Map(taskResults.map((r) => [r.taskId, r]));
  const strong = [];
  const review = [];
  const missed = [];
  for (const task of tasks) {
    const res = byId.get(task.id);
    if (!res) continue;
    const ratio = task.maxPoints > 0 ? effectiveTaskPoints(res) / task.maxPoints : 0;
    if (res.needsReview) review.push(`Task ${task.number} (${task.title})`);
    else if (ratio >= 0.85) strong.push(`**${task.title}**`);
    else missed.push(`Task ${task.number} (${task.title})`);
  }
  const parts = [];
  if (strong.length) parts.push(`Strong command of ${strong.join(', ')}.`);
  if (review.length) parts.push(`${review.join(', ')} still ${review.length === 1 ? 'needs' : 'need'} a quick check before finalizing.`);
  if (missed.length) parts.push(`Focus follow-up practice on ${missed.join(', ')}.`);
  return parts.length ? parts.join(' ') : 'All exam tasks have been reviewed and scored.';
}

/** What the browser may see: never the rubric, the model solution or any grading until the exam is graded. */
function sanitizeSimForClient(sim) {
  if (sim.status === 'graded') return sim;
  const { grading: _grading, ...rest } = sim;
  return { ...rest, tasks: sim.tasks.map(({ hiddenRubric: _r, modelSolution: _m, ...pub }) => pub) };
}

// ── solved-paper pages ───────────────────────────────────────────────────────────────────────────────────────
const blankForTask = (p, taskId) => p.userConfirmedBlank === true || (p.userConfirmedBlankTaskIds ?? []).includes(taskId);
const blankForAll = (p) => p.userConfirmedBlank === true || (p.taskIds.length > 0 && (p.userConfirmedBlankTaskIds ?? []).length > 0 && p.taskIds.every((t) => p.userConfirmedBlankTaskIds.includes(t)));

/** One rule shared by the upload screen, the page cap and the grader's page selection. */
function isPageIncludedForGrading(page, taskId) {
  if (page.taskIds.length === 0) return false;
  if (taskId && !page.taskIds.includes(taskId)) return false;
  const readable = (page.classification !== 'empty' && page.classification !== 'unreadable') || page.userConfirmedContent === true;
  if (!readable) return false;
  return taskId ? !blankForTask(page, taskId) : !blankForAll(page);
}

/** A blank or unreadable page linked to a task that the learner has neither confirmed as work nor as intentionally blank. */
function isPageUnresolvedExclusion(page, taskId) {
  if (page.taskIds.length === 0) return false;
  if (taskId && !page.taskIds.includes(taskId)) return false;
  if (page.classification !== 'empty' && page.classification !== 'unreadable') return false;
  if (page.userConfirmedContent === true) return false;
  return taskId ? !blankForTask(page, taskId) : !blankForAll(page);
}

function selectPagesForGrading(pages, maxPages = MAX_GRADED_PAGES) {
  const eligible = pages.filter((p) => isPageIncludedForGrading(p));
  return { eligiblePages: eligible, includedPages: eligible.slice(0, maxPages), excludedByLimit: eligible.slice(maxPages) };
}

/** True when a linked page was missing, unreadable, over the cap or excluded as blank and the learner has not resolved it. */
function taskHasUnresolvedPages(sim, taskId) {
  const pages = sim.solved?.pages;
  if (!pages) return false;
  const states = sim.grading?.gradedTaskPageStates?.[taskId];
  for (const p of pages) {
    if (!p.taskIds.includes(taskId)) continue;
    if (blankForTask(p, taskId)) continue;
    const st = states?.[p.page];
    if (st === 'included' || st === 'confirmed_blank') continue;
    if (st === 'raster_failed' || st === 'excluded_limit' || st === 'excluded_blank' || st === 'missing_file' || isPageUnresolvedExclusion(p, taskId)) return true;
  }
  return false;
}

/**
 * Evidence from a graded exam, only when the learner applies it. Tasks still flagged for review, or with unresolved pages,
 * stay out until they are clarified, confirmed blank or adjusted. Every exam task is unassisted; an adjusted score is marked
 * `manual` so it never counts as an independent spaced proof.
 */
function buildEvidenceFromSim(sim, at = nowIso()) {
  if (!sim.grading) return [];
  const out = [];
  for (const task of sim.tasks) {
    if (!task.roadmapNodeId) continue;
    const res = sim.grading.taskResults.find((r) => r.taskId === task.id);
    if (!res) continue;
    const adjusted = typeof res.overridePoints === 'number';
    if (res.needsReview || (!adjusted && taskHasUnresolvedPages(sim, task.id))) continue;
    const ratio = task.maxPoints > 0 ? effectiveTaskPoints(res) / task.maxPoints : 0;
    out.push({
      id: newId(),
      dedupeKey: `exam:${sim.id}:${task.id}`,
      at: sim.submittedAt ?? at,
      appliedAt: at,
      nodeId: task.roadmapNodeId,
      source: 'mock_exam',
      simId: sim.id,
      taskId: task.id,
      outcome: ratioOutcome(ratio),
      score: Math.round(ratio * 1000) / 1000,
      independent: true,
      manual: adjusted,
      missClass: res.missClass ?? null,
    });
  }
  return out;
}

module.exports = {
  MAX_GRADED_PAGES,
  clampPoints,
  effectiveTaskPoints,
  recalculateExamGrading,
  buildOverallFeedback,
  sanitizeSimForClient,
  isPageIncludedForGrading,
  isPageUnresolvedExclusion,
  selectPagesForGrading,
  taskHasUnresolvedPages,
  buildEvidenceFromSim,
};
