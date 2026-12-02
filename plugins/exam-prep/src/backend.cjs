'use strict';
// Exam prep, backend: exams (scope contract + roadmap), readiness, timed mock exams with a hidden rubric, a solved-paper upload
// graded per page, and the debrief. Prompts, schemas and rules adapted from lukemxlr/learnharness (AGPL-3.0-only); see README.
const fs = require('node:fs');
const path = require('node:path');
const { openStore } = require('./store.cjs');
const { newId, nowIso, str, bounded, safeId, daysUntil, clamp, half } = require('./util.cjs');
const providers = require('./providers.cjs');
const plan = require('./plan.cjs');
const generate = require('./generate.cjs');
const grade = require('./grade.cjs');
const pdf = require('./pdf.cjs');
const readiness = require('./readiness.cjs');
const scoring = require('./scoring.cjs');
const { sanitizeRoadmapNodes } = require('./dag.cjs');

const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;
const MAX_PAGES_STORED = 60;
const MATERIAL_CHARS = 36_000;
const HOUR = 3_600_000;
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const fail = (message) => { throw new Error(message); };
const asObject = (input) => (input && typeof input === 'object' && !Array.isArray(input) ? input : fail('Invalid input.'));
const textResult = (text, details = null) => ({ content: [{ type: 'text', text }], details });

exports.activate = function activate(ctx) {
  const store = openStore(ctx.dataDirectory);
  const alive = () => { if (ctx.signal.aborted) fail('The plugin is shutting down.'); };
  const jobs = new Map(); // simId/examId -> true while a worker runs in this process
  const offs = [];

  // A restart interrupts every unfinished worker; its record must not claim to be running.
  function reconcile() {
    for (const e of store.listExams()) if (e.job && !e.job.error) void store.updateExam(e.id, (x) => { x.job = { kind: x.job.kind, error: 'Interrupted by a restart. Try again.' }; return x; });
    for (const s of store.listSims()) if (s.job && !s.job.error) void store.updateSim(s.id, (x) => { x.job = { kind: x.job.kind, ...(x.job.taskId ? { taskId: x.job.taskId } : {}), error: 'Interrupted by a restart. Try again.' }; return x; });
  }
  reconcile();

  // ── models ─────────────────────────────────────────────────────────────────────────────────────────────────
  /** The configured strong slot (or the plugin's own choice); a vision-capable model when pages are involved. */
  async function resolveModel({ needVision = false } = {}) {
    const catalog = await ctx.inference.catalog();
    alive();
    const settings = store.settings();
    const pick = (pin) => {
      if (!pin?.model) return null;
      const entry = catalog.models.find((m) => m.provider === pin.model.provider && m.id === pin.model.id);
      return entry ? { pin, entry } : null;
    };
    const slot = ['strong', 'cheap', 'vision'].includes(settings.modelSlot) ? settings.modelSlot : 'strong';
    let chosen = pick(settings.modelOverride ? { model: settings.modelOverride } : catalog.slots?.[slot]);
    if (!chosen) fail(`No model is configured for the ${slot} slot. Set one in Settings → Agent → Models, or choose a model in Settings → Community plugins → Exam prep.`);
    if (needVision && !chosen.entry.input.includes('image')) {
      const v = pick(catalog.slots?.vision);
      if (!v || !v.entry.input.includes('image')) fail('Reading handwritten pages needs a model that accepts images. Set the vision model slot (Settings → Agent → Models), or choose an image-capable model for Exam prep.');
      chosen = v;
    }
    const level = chosen.pin.thinkingLevel;
    return { spec: { ...chosen.pin.model, ...(level && chosen.entry.supportedLevels.includes(level) ? { thinkingLevel: level } : {}) }, entry: chosen.entry };
  }

  async function runWorker(definitionId, { input, prompt, maxTurns, needVision = false, timeoutMs = 25 * 60_000, onStart }) {
    const model = await resolveModel({ needVision });
    const snap = ctx.workers.start(definitionId, { requestId: newId(), input, prompt, model: model.spec, purpose: 'user', maxTurns, timeoutMs });
    onStart?.(snap.id);
    const outcome = await ctx.workers.wait(snap.id, ctx.signal);
    if (outcome.status !== 'succeeded') fail(`${outcome.error?.message || 'The model did not return a result.'}${outcome.error?.code === 'max_turns' ? ' (it ran out of turns)' : ''}`);
    return { result: outcome.result, model };
  }

  // ── provider data, cached briefly ──────────────────────────────────────────────────────────────────────────
  const cache = new Map();
  async function cached(key, ttl, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await fn();
    cache.set(key, { at: Date.now(), value });
    return value;
  }
  const providerPractice = (course) => (course ? cached(`practice:${course}`, 15_000, () => providers.practice(course)) : []);
  const providerMistakes = (course) => (course ? cached(`mistakes:${course}`, 15_000, () => providers.mistakes(course)) : []);

  const topicNodes = (exam) => {
    const map = new Map();
    for (const n of exam.nodes) for (const t of n.libraryTopics ?? []) map.set(norm(t), [...(map.get(norm(t)) ?? []), n.id]);
    return map;
  };

  /** Everything readiness needs: applied exam evidence, plus practice and mistakes a provider reports for linked topics. */
  async function readinessFor(exam, sims) {
    const evidenceByNode = new Map();
    const push = (e) => evidenceByNode.set(e.nodeId, [...(evidenceByNode.get(e.nodeId) ?? []), e]);
    for (const e of exam.evidence ?? []) push(e);
    const mistakesByNode = new Map();
    if (exam.course) {
      const byTopic = topicNodes(exam);
      for (const r of await providerPractice(exam.course)) {
        for (const nodeId of byTopic.get(norm(r.topic)) ?? []) {
          const hints = Number(r.hints ?? 0);
          const outcome = r.outcome === 'right' ? (hints > 0 ? 'solved_with_hints' : 'solved') : r.outcome === 'partly' ? 'partial' : r.outcome === 'wrong' ? 'incorrect' : null;
          if (!outcome || !r.at) continue;
          push({ id: `p:${r.at}:${nodeId}`, at: r.at, nodeId, source: 'practice', outcome, score: outcome === 'solved' || outcome === 'solved_with_hints' ? 1 : outcome === 'partial' ? 0.5 : 0, independent: hints === 0 && r.outcome === 'right' });
        }
      }
      for (const m of await providerMistakes(exam.course)) {
        for (const nodeId of byTopic.get(norm(m.topic)) ?? []) mistakesByNode.set(nodeId, [...(mistakesByNode.get(nodeId) ?? []), m]);
      }
    }
    return readiness.computeReadiness({ exam, evidenceByNode, mistakesByNode, sims });
  }

  const simSummary = (s) => {
    const g = s.grading;
    return {
      id: s.id, examId: s.examId ?? null, title: s.title, subject: s.subject, status: s.status, taskCount: s.tasks.length,
      totalPoints: s.tasks.reduce((a, t) => a + t.maxPoints, 0), durationMinutes: s.durationMinutes,
      scoreRatio: g ? g.provisionalRatio : null, needsReviewCount: g ? g.needsReviewCount : 0, applied: Boolean(g?.appliedAt),
      createdAt: s.createdAt, updatedAt: s.updatedAt, submittedAt: s.submittedAt ?? null, job: s.job ?? null,
    };
  };
  const simsOf = (examId) => store.listSims().filter((s) => s.examId === examId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  async function examView(exam) {
    const sims = simsOf(exam.id);
    return { exam: publicExam(exam), readiness: await readinessFor(exam, sims), sims: sims.map(simSummary), job: jobView(exam.job), libraryAvailable: providers.describe().some((p) => p.methods.includes('problems')) };
  }
  const publicExam = (exam) => {
    const { evidence: _evidence, ...rest } = exam;
    return { ...rest, evidenceCount: (exam.evidence ?? []).length, job: undefined };
  };
  function jobView(job) {
    if (!job) return null;
    let status = null;
    let activity = null;
    if (job.taskId) {
      try {
        const t = ctx.workers.get(job.taskId);
        status = t.status;
        activity = t.activity ?? null;
      } catch { /* the record may be gone */ }
    }
    return { kind: job.kind, startedAt: job.startedAt ?? null, error: job.error ?? null, status, activity, ...(job.forTask ? { forTask: job.forTask } : {}) };
  }

  // ── exams ──────────────────────────────────────────────────────────────────────────────────────────────────
  const reg = (name, handler) => ctx.handle(name, (input = {}) => { alive(); return handler(asObject(input)); });
  const materialDir = (examId) => path.join(store.dir, 'materials', safeId(examId, 'exam id'));
  const readMaterial = (examId, m) => { try { return fs.readFileSync(path.join(materialDir(examId), `${safeId(m.id)}.md`), 'utf8'); } catch { return ''; } };

  reg('state', async () => {
    const exams = [];
    for (const e of store.listExams().filter((x) => x.status !== 'archived')) {
      const v = await examView(e);
      exams.push({ ...v.exam, readiness: v.readiness, sims: v.sims.slice(0, 5), job: v.job });
    }
    const open = store.listSims().filter((s) => (s.status === 'in_progress' || (s.status === 'draft' && s.tasks.length)) && !s.job?.error).map(simSummary);
    return { exams, openSims: open, providers: providers.describe(), settings: store.settings(), pdf: await pdf.available() };
  });

  reg('course-info', async ({ course }) => {
    const code = str(course, 24).toUpperCase();
    if (!code) return { code: '', name: '', dates: [], topics: 0, problems: 0 };
    const [list, dates, topics, problems] = await Promise.all([providers.courses(), providers.examDates(code), providers.topics(code), providers.problems(code, { limit: 1 })]);
    return { code, name: list.find((c) => c.code === code)?.name ?? '', dates: dates.slice(0, 8), topics: topics.length, problems: problems.length };
  });
  reg('courses', async () => ({ courses: await providers.courses() }));

  reg('create-exam', async (i) => {
    const title = str(i.title, 160);
    if (!title) fail('Give the exam a title.');
    const date = str(i.examDate, 10);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('The exam date must be YYYY-MM-DD.');
    const now = nowIso();
    const exam = {
      id: newId(), kind: i.kind === 'learning_goal' ? 'learning_goal' : 'exam', title, subject: str(i.subject, 120) || str(i.course, 24) || title,
      course: str(i.course, 24).toUpperCase(), ...(date ? { examDate: date } : {}), status: 'active',
      scopeText: str(i.scopeText, 20_000),
      scopeContract: { summary: '', includedTopics: [], excludedTopics: [], permittedAids: [], sourceAnchors: [] }, modules: [], nodes: [],
      materials: [], evidence: [], linkedSimIds: [], job: null, createdAt: now, updatedAt: now,
    };
    await store.putExam(exam);
    for (const m of Array.isArray(i.materials) ? i.materials : []) if (m?.text) await addMaterial(exam.id, m.name, m.text);
    return examView(store.getExam(exam.id));
  });

  async function addMaterial(examId, name, text) {
    const t = String(text ?? '');
    if (!t.trim()) fail('That material is empty.');
    if (t.length > 2_500_000) fail('That material is too long (2.5 million characters at most).');
    const id = newId();
    fs.mkdirSync(materialDir(examId), { recursive: true });
    fs.writeFileSync(path.join(materialDir(examId), `${id}.md`), t);
    await store.updateExam(examId, (e) => { e.materials.push({ id, name: str(name, 160) || 'Material', chars: t.length, addedAt: nowIso() }); return e; });
    return id;
  }
  reg('add-material', async ({ examId, name, text }) => { await addMaterial(examId, name, text); return examView(store.getExam(examId)); });
  reg('remove-material', async ({ examId, materialId }) => {
    await store.updateExam(examId, (e) => { e.materials = e.materials.filter((m) => m.id !== materialId); return e; });
    fs.rmSync(path.join(materialDir(examId), `${safeId(materialId)}.md`), { force: true });
    return examView(store.getExam(examId));
  });

  reg('get-exam', async ({ id }) => {
    const exam = store.getExam(id) ?? fail('No such exam.');
    return examView(exam);
  });

  reg('update-exam', async ({ id, patch }) => {
    const p = asObject(patch);
    await store.updateExam(id, (e) => {
      if (p.title !== undefined) e.title = str(p.title, 160) || e.title;
      if (p.subject !== undefined) e.subject = str(p.subject, 120) || e.subject;
      if (p.course !== undefined) e.course = str(p.course, 24).toUpperCase();
      if (p.examDate !== undefined) {
        const d = str(p.examDate, 10);
        if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) fail('The exam date must be YYYY-MM-DD.');
        if (d) e.examDate = d; else delete e.examDate;
      }
      if (p.scopeText !== undefined) e.scopeText = str(p.scopeText, 20_000);
      if (p.status === 'archived' || p.status === 'active') e.status = p.status;
      if (p.scopeContract) {
        const sc = asObject(p.scopeContract);
        const list = (v) => (Array.isArray(v) ? v.map((x) => str(x, 200)).filter(Boolean) : []);
        e.scopeContract = { ...e.scopeContract, summary: str(sc.summary, 1200), includedTopics: list(sc.includedTopics), excludedTopics: list(sc.excludedTopics), permittedAids: list(sc.permittedAids), ...(sc.examFormat ? { examFormat: str(sc.examFormat, 400) } : {}), confirmedAt: nowIso() };
        if (!sc.examFormat) delete e.scopeContract.examFormat;
      }
      if (Array.isArray(p.nodes)) {
        const nodes = p.nodes.map((n, idx) => ({
          id: str(n.id, 40) || `node_${newId().slice(0, 6)}`, moduleId: str(n.moduleId, 40) || e.modules[0]?.id || 'mod_1', title: str(n.title, 160) || `Topic ${idx + 1}`, description: str(n.description, 600),
          operators: Array.isArray(n.operators) ? n.operators.map((o) => str(o, 40)).filter(Boolean) : [], prerequisites: Array.isArray(n.prerequisites) ? n.prerequisites.map(String) : [],
          libraryTopics: Array.isArray(n.libraryTopics) ? n.libraryTopics.map((t) => str(t, 160)).filter(Boolean) : [], ...(n.optional ? { optional: true } : {}), ...(n.integrativeCheckpoint ? { integrativeCheckpoint: true } : {}),
          estimatedMinutes: Number(n.estimatedMinutes) > 0 ? Math.round(Number(n.estimatedMinutes)) : 25,
        }));
        e.nodes = sanitizeRoadmapNodes(nodes);
        if (!e.modules.length && e.nodes.length) e.modules = [{ id: 'mod_1', title: 'Topics', order: 1 }];
      }
      return e;
    });
    return examView(store.getExam(id));
  });

  reg('delete-exam', async ({ id }) => {
    const exam = store.getExam(id) ?? fail('No such exam.');
    for (const s of simsOf(exam.id)) await store.deleteSim(s.id);
    fs.rmSync(materialDir(exam.id), { recursive: true, force: true });
    await store.deleteExam(exam.id);
    return { ok: true };
  });

  // ── study plan (scope contract + roadmap) ──────────────────────────────────────────────────────────────────
  reg('build-plan', async ({ id, scopeText }) => {
    const exam = store.getExam(id) ?? fail('No such exam.');
    if (exam.job && !exam.job.error) fail('A study plan is already being built.');
    if (typeof scopeText === 'string') await store.updateExam(id, (e) => { e.scopeText = str(scopeText, 20_000); return e; });
    const fresh = store.getExam(id);
    const materials = fresh.materials.map((m) => ({ name: m.name, text: readMaterial(id, m) })).filter((m) => m.text);
    if (fresh.course) for (const m of (await providers.material(fresh.course)).slice(0, 6)) materials.push({ name: m.name, text: m.text });
    const courseTopics = fresh.course ? await providers.topics(fresh.course) : [];
    if (!fresh.scopeText.trim() && !materials.length && !courseTopics.length) fail('Describe what the exam covers, or add material (notes, a syllabus, a past paper) first.');
    await store.updateExam(id, (e) => { e.job = { kind: 'plan', startedAt: nowIso() }; return e; });
    void (async () => {
      try {
        const prompt = plan.buildPrompt({ exam: fresh, scopeText: fresh.scopeText, materials, courseTopics });
        const { result } = await runWorker('plan-v1', { input: { examId: id }, prompt, maxTurns: 5, onStart: (taskId) => void store.updateExam(id, (e) => { if (e.job) e.job.taskId = taskId; return e; }) });
        const filled = plan.fillPlan(result, fresh);
        await store.updateExam(id, (e) => {
          e.scopeContract = { ...filled.scopeContract, ...(e.scopeContract.confirmedAt ? {} : {}) };
          e.modules = filled.modules;
          e.nodes = filled.nodes;
          e.job = null;
          return e;
        });
      } catch (error) {
        await store.updateExam(id, (e) => { e.job = { kind: 'plan', error: str(error?.message ?? error, 500) }; return e; }).catch(() => {});
      }
    })();
    return examView(store.getExam(id));
  });
  reg('dismiss-job', async ({ id, simId }) => {
    if (simId) await store.updateSim(simId, (s) => { s.job = null; return s; });
    else await store.updateExam(id, (e) => { e.job = null; return e; });
    return { ok: true };
  });

  // ── mock exams ─────────────────────────────────────────────────────────────────────────────────────────────
  /** Past-paper candidates from providers: the weakest topics first, then everything the course holds, newest tests first. */
  async function candidatesFor(exam, focusNodes) {
    if (!exam?.course) return [];
    const out = new Map();
    const add = (list) => { for (const p of list) if (!out.has(p.ref)) out.set(p.ref, p); };
    for (const n of focusNodes.slice(0, 8)) {
      if (n.libraryTopics?.length) add(await providers.problems(exam.course, { topics: n.libraryTopics, kinds: ['test', 'quiz', 'tutorial', 'problem set', 'practice'], limit: 8 }));
    }
    add(await providers.problems(exam.course, { kinds: ['test', 'quiz'], limit: 25 }));
    if (out.size < 20) add(await providers.problems(exam.course, { limit: 25 }));
    return [...out.values()].slice(0, 45);
  }

  reg('create-sim', async (i) => {
    const exam = i.examId ? store.getExam(i.examId) ?? fail('No such exam.') : null;
    const subject = str(i.subject, 120) || exam?.subject || 'General';
    const durationMinutes = i.durationMinutes === null ? null : Number.isFinite(Number(i.durationMinutes)) && Number(i.durationMinutes) > 0 ? Math.min(360, Math.round(Number(i.durationMinutes))) : 45;
    const taskCount = Number.isFinite(Number(i.taskCount)) && Number(i.taskCount) > 0 ? clamp(Math.round(Number(i.taskCount)), 1, 12) : undefined;
    const now = nowIso();
    const sim = {
      id: newId(), ...(exam ? { examId: exam.id } : {}), title: str(i.title, 160) || (exam ? `${exam.title}: practice exam` : `${subject} practice exam`), subject,
      sourceMode: exam ? 'exam_scope' : 'prompt', ...(i.sourcePrompt ? { sourcePrompt: str(i.sourcePrompt, 4000) } : {}),
      status: 'draft', durationMinutes, permittedAids: exam?.scopeContract.permittedAids ?? [], instructions: '', tasks: [], answers: {}, elapsedSeconds: 0,
      job: i.templateOnly ? null : { kind: 'generate', startedAt: now }, createdAt: now, updatedAt: now,
    };
    await store.putSim(sim);
    if (exam) await store.updateExam(exam.id, (e) => { e.linkedSimIds = [sim.id, ...e.linkedSimIds]; return e; });

    const finish = async (paper, extra = {}) => {
      const answers = Object.fromEntries(paper.tasks.map((t) => [t.id, { taskId: t.id, text: '', attachmentIds: [], flagged: false, updatedAt: new Date(0).toISOString() }]));
      await store.updateSim(sim.id, (s) => { Object.assign(s, { title: paper.title, instructions: paper.instructions, permittedAids: paper.permittedAids, tasks: paper.tasks, answers, job: null }, extra); return s; });
      for (const t of paper.tasks) if (t.sourceRef) await saveFigure(sim.id, t).catch(() => {});
    };
    const run = async () => {
      if (i.templateOnly) return finish(generate.templatePaper({ title: sim.title, subject, taskCount, exam: exam ?? undefined, permittedAids: sim.permittedAids }));
      const states = exam ? new Map((await readinessFor(exam, simsOf(exam.id))).topics.map((t) => [t.nodeId, t])) : new Map();
      const order = { watchpoint: 0, with_hints: 1, untested: 2, provisional_independent: 3, consolidated: 4 };
      const focusIds = Array.isArray(i.focusNodeIds) ? i.focusNodeIds.map(String) : [];
      const nodes = (exam?.nodes ?? []).filter((n) => !n.optional);
      const focusNodes = (focusIds.length ? nodes.filter((n) => focusIds.includes(n.id)) : [...nodes].sort((a, b) => (order[states.get(a.id)?.status] ?? 2) - (order[states.get(b.id)?.status] ?? 2))).slice(0, 10);
      const materialExcerpts = [];
      if (exam) {
        let budget = MATERIAL_CHARS;
        for (const m of exam.materials) { const text = readMaterial(exam.id, m).slice(0, Math.max(0, budget)); if (text) { materialExcerpts.push({ name: m.name, text }); budget -= text.length; } }
      }
      const useLibrary = i.useLibrary !== false;
      const candidates = useLibrary ? await candidatesFor(exam, focusNodes) : [];
      const input = { exam: exam ?? undefined, subject, title: i.title, durationMinutes, taskCount, permittedAids: exam?.scopeContract.permittedAids, sourcePrompt: i.sourcePrompt, focus: focusNodes.map((n) => ({ nodeId: n.id, title: n.title, status: states.get(n.id)?.status ?? 'untested' })), materialExcerpts, candidates };
      const candidateRefs = candidates.map((c) => c.ref);
      const { result, model } = await runWorker('generate-exam-v1', { input: { candidateRefs }, prompt: generate.buildPrompt(input), maxTurns: 14, needVision: false, onStart: (taskId) => void store.updateSim(sim.id, (s) => { if (s.job) s.job.taskId = taskId; return s; }) });
      const paper = generate.fillPaper(result, { exam, subject, title: i.title, permittedAids: input.permittedAids, candidateRefs });
      await finish(paper, { model: `${model.spec.provider}:${model.spec.id}`, sources: { materials: materialExcerpts.map((m) => m.name), candidates: candidates.length, fromLibrary: paper.tasks.filter((t) => t.sourceRef).length } });
    };
    void run().catch((error) => store.updateSim(sim.id, (s) => { s.job = { kind: 'generate', error: str(error?.message ?? error, 500) }; return s; }).catch(() => {}));
    return { sim: clientSim(store.getSim(sim.id)) };
  });

  async function saveFigure(simId, task) {
    const pic = await providers.picture(task.sourceRef, 'question');
    if (!pic?.data) return;
    const dir = path.join(store.simDir(simId), 'figures');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${safeId(task.id)}.png`), Buffer.from(pic.data, 'base64'));
    await store.updateSim(simId, (s) => { const t = s.tasks.find((x) => x.id === task.id); if (t) t.hasFigure = true; return s; });
  }

  /** The browser's view of a paper: the rubric, the solution and the grading stay server-side until the exam is graded. */
  function clientSim(sim) {
    const s = scoring.sanitizeSimForClient(sim);
    const rest = s;
    return { ...rest, job: jobView(sim.job), pageLimit: scoring.MAX_GRADED_PAGES, ...(sim.status === 'graded' ? { debrief: debrief(sim) } : {}) };
  }
  reg('get-sim', async ({ id }) => {
    const sim = store.getSim(id) ?? fail('No such exam paper.');
    const exam = sim.examId ? store.getExam(sim.examId) : null;
    return { sim: clientSim(sim), exam: exam ? { id: exam.id, title: exam.title, course: exam.course } : null };
  });
  reg('list-sims', async ({ examId }) => ({ sims: (examId ? simsOf(examId) : store.listSims()).map(simSummary) }));
  reg('delete-sim', async ({ id }) => {
    const sim = store.getSim(id) ?? fail('No such exam paper.');
    if (sim.job && !sim.job.error) fail('Wait for the running step to finish first.');
    if (sim.examId) await store.updateExam(sim.examId, (e) => { e.linkedSimIds = e.linkedSimIds.filter((x) => x !== id); e.evidence = e.evidence.filter((x) => x.simId !== id); return e; }).catch(() => {});
    await store.deleteSim(id);
    return { ok: true };
  });
  reg('figure', async ({ simId, taskId }) => {
    const file = path.join(store.simDir(simId), 'figures', `${safeId(taskId)}.png`);
    try { return { dataUrl: `data:image/png;base64,${fs.readFileSync(file).toString('base64')}` }; } catch { return { none: true }; }
  });

  reg('start-sim', async ({ id }) => {
    const sim = await store.updateSim(id, (s) => {
      if (s.job && !s.job.error) fail('The paper is still being prepared.');
      if (!s.tasks.length) fail('This paper has no tasks.');
      if (s.status === 'draft') { s.status = 'in_progress'; s.startedAt = nowIso(); }
      return s;
    });
    return { sim: clientSim(sim) };
  });

  /** Autosave: a save that was typed before the stored one never overwrites it, and the timer never runs backwards. */
  async function saveDraft(id, answers, elapsedSeconds) {
    return store.updateSim(id, (s) => {
      if (s.status === 'graded' || s.submittedAt) fail('A submitted exam cannot change its answers.');
      if (s.status === 'draft') fail('Start the exam first.');
      for (const [taskId, delta] of Object.entries(answers && typeof answers === 'object' ? answers : {})) {
        if (!s.tasks.some((t) => t.id === taskId)) continue;
        const cur = s.answers[taskId] ?? { taskId, text: '', attachmentIds: [], flagged: false, updatedAt: new Date(0).toISOString() };
        const editedAt = Date.parse(delta?.updatedAt);
        if (Number.isFinite(editedAt) && editedAt <= Date.parse(cur.updatedAt)) continue;
        s.answers[taskId] = { taskId, text: typeof delta?.text === 'string' ? delta.text.slice(0, 60_000) : cur.text, attachmentIds: [], flagged: typeof delta?.flagged === 'boolean' ? delta.flagged : cur.flagged, updatedAt: Number.isFinite(editedAt) ? new Date(editedAt).toISOString() : nowIso() };
      }
      if (Number.isFinite(Number(elapsedSeconds)) && Number(elapsedSeconds) >= 0) s.elapsedSeconds = Math.max(s.elapsedSeconds || 0, Math.round(Number(elapsedSeconds)));
      return s;
    });
  }
  reg('save-draft', async ({ id, answers, elapsedSeconds }) => {
    const sim = await saveDraft(id, answers, elapsedSeconds);
    return { elapsedSeconds: sim.elapsedSeconds, updatedAt: sim.updatedAt };
  });

  // ── the solved paper (PDF export from GoodNotes, or photos) ─────────────────────────────────────────────────
  const uploadsDir = (simId) => path.join(store.simDir(simId), 'uploads');
  const MAGIC = (b) => (b.subarray(0, 5).toString('latin1') === '%PDF-' ? 'pdf' : b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG' ? 'png' : b[0] === 0xff && b[1] === 0xd8 ? 'jpg' : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp' : null);
  const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

  reg('upload-chunk', async ({ simId, uploadId, index, total, name, data }) => {
    const sim0 = store.getSim(simId) ?? fail('No such exam paper.');
    if (sim0.status === 'graded' || sim0.submittedAt) fail('The exam was already submitted.');
    if (sim0.status === 'draft') fail('Start the exam first.');
    const up = safeId(uploadId, 'upload id');
    const i = Number(index);
    const n = Number(total);
    if (!Number.isInteger(i) || !Number.isInteger(n) || i < 0 || n < 1 || i >= n || n > 80) fail('Invalid upload chunk.');
    const bytes = Buffer.from(String(data ?? ''), 'base64');
    if (!bytes.length || bytes.length > 2_400_000) fail('Invalid upload chunk size.');
    const dir = path.join(uploadsDir(simId), `${up}.parts`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, String(i).padStart(4, '0')), bytes);
    if (i < n - 1) return { done: false };
    const parts = fs.readdirSync(dir).sort();
    if (parts.length !== n) fail('The upload is incomplete. Try again.');
    const whole = Buffer.concat(parts.map((p) => fs.readFileSync(path.join(dir, p))));
    fs.rmSync(dir, { recursive: true, force: true });
    if (whole.length > MAX_UPLOAD_BYTES) fail('That file is too large (60 MB at most).');
    return { done: true, sim: await ingestUpload(simId, up, str(name, 160) || 'solved paper', whole) };
  });

  async function ingestUpload(simId, fileId, name, whole) {
    const kind = MAGIC(whole);
    if (!kind) fail('Only PDF files and PNG, JPEG or WebP photos can be graded.');
    const sim = store.getSim(simId);
    const used = (sim.solved?.pages ?? []).length;
    const start = (sim.solved?.pages ?? []).reduce((m, p) => Math.max(m, p.page), 0) + 1;
    if (used >= MAX_PAGES_STORED) fail(`At most ${MAX_PAGES_STORED} pages can be attached.`);
    const dir = uploadsDir(simId);
    fs.mkdirSync(dir, { recursive: true });
    const pagesDir = path.join(store.simDir(simId), 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    let found;
    let warnings = [];
    const file = path.join(dir, `${fileId}.${kind}`);
    fs.writeFileSync(file, whole);
    if (kind === 'pdf') {
      if (!(await pdf.available())) { fs.rmSync(file, { force: true }); fail('Reading a PDF needs poppler (pdftoppm). Install poppler-utils, or attach photos of the pages instead.'); }
      let inspected;
      try { inspected = await pdf.inspectPdf(file, pagesDir, { maxPages: MAX_PAGES_STORED - used, start }); } catch (error) { fs.rmSync(file, { force: true }); fail(`Could not read this PDF: ${str(error.message, 160)}`); }
      if (!inspected.pages.length) { fs.rmSync(file, { force: true }); fail('This PDF has no pages.'); }
      found = inspected.pages.map((p) => ({ ...p, file: fileId, image: `page-${p.page}.png`, mime: 'image/png' }));
      warnings = inspected.warnings;
    } else {
      const image = `page-${start}.${kind}`;
      fs.copyFileSync(file, path.join(pagesDir, image));
      found = [{ page: start, file: fileId, image, mime: MIME[kind], classification: 'scanned_image', text: '' }];
    }
    const mapped = pdf.mapPagesToTasks(sim.tasks, found).map((p, idx) => ({ ...p, image: found[idx].image, mime: found[idx].mime }));
    return clientSim(await store.updateSim(simId, (s) => {
      const solved = s.solved ?? { files: [], pages: [] };
      solved.files.push({ id: fileId, name, kind, pages: mapped.map((p) => p.page), warnings, uploadedAt: nowIso() });
      solved.pages.push(...mapped);
      s.solved = solved;
      return s;
    }));
  }

  reg('remove-upload', async ({ simId, fileId }) => {
    const sim = await store.updateSim(simId, (s) => {
      if (s.status === 'graded' || s.submittedAt) fail('The exam was already submitted.');
      const f = s.solved?.files.find((x) => x.id === fileId);
      if (!f) return s;
      for (const p of s.solved.pages.filter((x) => x.file === fileId)) fs.rmSync(path.join(store.simDir(simId), 'pages', p.image), { force: true });
      s.solved.pages = s.solved.pages.filter((x) => x.file !== fileId);
      s.solved.files = s.solved.files.filter((x) => x.id !== fileId);
      fs.rmSync(path.join(uploadsDir(simId), `${safeId(fileId)}.${f.kind}`), { force: true });
      if (!s.solved.files.length) delete s.solved;
      return s;
    });
    return { sim: clientSim(sim) };
  });

  reg('set-page', async ({ simId, page, taskIds, userConfirmedContent, userConfirmedBlank }) => {
    const sim = await store.updateSim(simId, (s) => {
      const p = s.solved?.pages.find((x) => x.page === Number(page));
      if (!p) fail('No such page.');
      const valid = new Set(s.tasks.map((t) => t.id));
      if (Array.isArray(taskIds)) { p.taskIds = [...new Set(taskIds.map(String).filter((t) => valid.has(t)))]; p.matchSource = 'manual'; delete p.userConfirmedBlankTaskIds; }
      if (typeof userConfirmedContent === 'boolean') { if (userConfirmedContent) { p.userConfirmedContent = true; delete p.userConfirmedBlank; } else delete p.userConfirmedContent; }
      if (typeof userConfirmedBlank === 'boolean') { if (userConfirmedBlank) { p.userConfirmedBlank = true; delete p.userConfirmedContent; } else delete p.userConfirmedBlank; }
      return s;
    });
    return { sim: clientSim(sim) };
  });

  reg('page-image', async ({ simId, page }) => {
    const sim = store.getSim(simId) ?? fail('No such exam paper.');
    const p = sim.solved?.pages.find((x) => x.page === Number(page)) ?? fail('No such page.');
    const buf = fs.readFileSync(path.join(store.simDir(simId), 'pages', safeId(p.image.replace(/\.[a-z]+$/, ''), 'page')) + path.extname(p.image));
    return { dataUrl: `data:${p.mime};base64,${buf.toString('base64')}` };
  });

  // ── submit and grade ───────────────────────────────────────────────────────────────────────────────────────
  const pageFile = (simId, p) => path.join(store.simDir(simId), 'pages', p.image);

  /** Which pages each task's grader may look at, and what happened to the ones it may not (recorded for the results). */
  function collectPages(sim) {
    const { includedPages, excludedByLimit } = scoring.selectPagesForGrading(sim.solved?.pages ?? []);
    const included = new Set(includedPages.map((p) => p.page));
    const pagesByTask = new Map();
    const states = {};
    const flagged = new Set();
    for (const task of sim.tasks) {
      states[task.id] = {};
      for (const p of (sim.solved?.pages ?? []).filter((x) => x.taskIds.includes(task.id))) {
        let st;
        if (scoring.isPageUnresolvedExclusion(p, task.id)) { st = 'excluded_blank'; flagged.add(task.id); }
        else if (!scoring.isPageIncludedForGrading(p, task.id)) st = 'confirmed_blank';
        else if (!included.has(p.page) && excludedByLimit.some((x) => x.page === p.page)) { st = 'excluded_limit'; flagged.add(task.id); }
        else if (!fs.existsSync(pageFile(sim.id, p))) { st = 'missing_file'; flagged.add(task.id); }
        else {
          st = 'included';
          pagesByTask.set(task.id, [...(pagesByTask.get(task.id) ?? []), { page: p.page, taskIds: p.taskIds, image: p.image, mime: p.mime, text: p.text ?? '' }]);
        }
        states[task.id][p.page] = st;
      }
    }
    return { pagesByTask, states, flagged };
  }

  const viewed = new Map(); // worker task id -> Set of pages it looked at
  function viewPageTool(simId, wctx) {
    const allowed = new Set((wctx.input?.pages ?? []).map(Number));
    return {
      name: 'view_page',
      label: 'View solved-paper page',
      description: "Look at one page of the learner's solved paper. Pages are numbered as listed under each task.",
      parameters: { type: 'object', additionalProperties: false, required: ['page'], properties: { page: { type: 'integer', minimum: 1 } } },
      execute: async (_id, input) => {
        const n = Number(input.page);
        if (!allowed.has(n)) return textResult(`Page ${n} is not part of this grading request. Pages: ${[...allowed].join(', ') || 'none'}.`);
        const sim = store.getSim(simId);
        const p = sim?.solved?.pages.find((x) => x.page === n);
        if (!p) return textResult(`Page ${n} is missing.`);
        const set = viewed.get(wctx.taskId) ?? new Set();
        set.add(n);
        viewed.set(wctx.taskId, set);
        const data = fs.readFileSync(pageFile(simId, p)).toString('base64');
        return { content: [{ type: 'text', text: `Page ${n}${p.text ? `\nText layer (may be incomplete): ${p.text.replace(/\s+/g, ' ').slice(0, 1200)}` : ''}` }, { type: 'image', data, mimeType: p.mime }], details: { page: n } };
      },
    };
  }

  async function gradeSim(simId) {
    const sim = store.getSim(simId);
    const { pagesByTask, states, flagged } = collectPages(sim);
    const batches = grade.planBatches(sim.tasks, pagesByTask);
    const results = [];
    const feedback = [];
    let modelStamp = '';
    for (const batch of batches) {
      const batchPagesByTask = new Map(batch.tasks.map((t) => [t.id, pagesByTask.get(t.id) ?? []]));
      const wantViewed = new Map(batch.tasks.map((t) => [t.id, (pagesByTask.get(t.id) ?? []).map((p) => p.page).filter((pg) => batch.pages.some((bp) => bp.page === pg))]));
      const input = { simId, taskIds: batch.tasks.map((t) => t.id), pages: batch.pages.map((p) => p.page), required: Object.fromEntries(wantViewed) };
      const { result, model } = await runWorker('grade-exam-v1', {
        input, prompt: grade.buildPrompt(sim, batch.tasks, batchPagesByTask), maxTurns: 14, needVision: batch.pages.length > 0,
        onStart: (taskId) => void store.updateSim(simId, (s) => { if (s.job) s.job.taskId = taskId; return s; }),
      });
      modelStamp = `${model.spec.provider}:${model.spec.id}`;
      feedback.push(str(result.overallFeedback, 2000));
      for (const r of result.taskResults) {
        const task = batch.tasks.find((t) => t.id === String(r.taskId));
        if (!task) continue;
        const norm1 = grade.normalizeTaskGrade(task, r, [], (pagesByTask.get(task.id) ?? []).length > 0);
        results.push(batch.truncated ? { ...norm1, needsReview: true, uncertaintyReason: norm1.uncertaintyReason ?? `More than ${grade.MAX_PAGES_PER_BATCH} pages belong to this task: please verify the grading.` } : norm1);
      }
    }
    const patched = results.map((r) => (flagged.has(r.taskId) ? { ...r, needsReview: true, uncertaintyReason: r.uncertaintyReason ?? 'A linked page was blank, unreadable, over the 24-page limit or missing, so it was not graded: confirm it as blank, link another page, or adjust the score.' } : r));
    const grading = scoring.recalculateExamGrading(sim.tasks, patched, { gradedAt: nowIso(), model: modelStamp || 'template', overallFeedback: feedback.join(' ').trim() || 'Practice exam graded.', gradedTaskPageStates: states });
    return grading;
  }

  reg('submit-sim', async ({ id, answers, elapsedSeconds }) => {
    const cur = store.getSim(id) ?? fail('No such exam paper.');
    if (cur.job && !cur.job.error) fail('Grading is already in progress.');
    if (cur.status === 'draft') fail('Start the exam first.');
    if (cur.status === 'graded') return { sim: clientSim(cur) };
    if ((answers || elapsedSeconds !== undefined) && cur.status === 'in_progress' && !cur.submittedAt) await saveDraft(id, answers, elapsedSeconds);
    await store.updateSim(id, (s) => { s.submittedAt = s.submittedAt ?? nowIso(); s.job = { kind: 'grade', startedAt: nowIso() }; return s; });
    void (async () => {
      try {
        const grading = await gradeSim(id);
        await store.updateSim(id, (s) => { s.grading = grading; s.status = 'graded'; s.job = null; return s; });
      } catch (error) {
        await store.updateSim(id, (s) => { s.job = { kind: 'grade', error: str(error?.message ?? error, 500) }; return s; }).catch(() => {});
      }
    })();
    return { sim: clientSim(store.getSim(id)) };
  });
  reg('clarify-task', async ({ simId, taskId, note }) => {
    const text = str(note, 3000);
    if (!text) fail('Write what the grader should know (for example what a hard-to-read step says).');
    const sim0 = store.getSim(simId) ?? fail('No such exam paper.');
    if (sim0.status !== 'graded') fail('Only a graded exam can be re-checked.');
    if (sim0.job && !sim0.job.error) fail('Wait for the running step to finish first.');
    const task = sim0.tasks.find((t) => t.id === taskId) ?? fail('No such task.');
    await store.updateSim(simId, (s) => { s.job = { kind: 'regrade', startedAt: nowIso(), taskId: undefined, forTask: taskId }; return s; });
    void (async () => {
      try {
        const sim = store.getSim(simId);
        const prev = sim.grading.taskResults.find((r) => r.taskId === taskId);
        const { pagesByTask } = collectPages(sim);
        const pages = pagesByTask.get(taskId) ?? [];
        const { result } = await runWorker('regrade-task-v1', {
          input: { simId, taskIds: [taskId], pages: pages.map((p) => p.page), required: { [taskId]: pages.map((p) => p.page) } },
          prompt: grade.buildRegradePrompt(sim, task, prev, text, pages), maxTurns: 10, needVision: pages.length > 0,
          onStart: (tid) => void store.updateSim(simId, (s) => { if (s.job) s.job.taskId = tid; return s; }),
        });
        const updated = grade.normalizeTaskGrade(task, { ...result.taskResult, taskId }, prev.clarifications, pages.length > 0);
        const note2 = { id: newId(), at: nowIso(), learnerNote: text, previousPoints: scoring.effectiveTaskPoints(prev), newPoints: scoring.effectiveTaskPoints(updated), actor: 'ai_reevaluator' };
        await mutateGrading(simId, (g, s) => { g.taskResults = g.taskResults.map((r) => (r.taskId === taskId ? { ...updated, clarifications: [...prev.clarifications, note2] } : r)); });
      } catch (error) {
        await store.updateSim(simId, (s) => { s.job = { kind: 'regrade', error: str(error?.message ?? error, 500) }; return s; }).catch(() => {});
      }
    })();
    return { sim: clientSim(store.getSim(simId)) };
  });

  /** Apply a change to the grading, recompute totals and the summary, and refresh applied readiness evidence if any. */
  async function mutateGrading(simId, change) {
    const sim = await store.updateSim(simId, (s) => {
      const g = structuredClone(s.grading);
      change(g, s);
      s.grading = scoring.recalculateExamGrading(s.tasks, g.taskResults, { gradedAt: g.gradedAt, model: g.model, overallFeedback: scoring.buildOverallFeedback(s.tasks, g.taskResults), appliedAt: g.appliedAt, gradedPageStates: g.gradedPageStates, gradedTaskPageStates: g.gradedTaskPageStates });
      s.job = null;
      return s;
    });
    if (sim.grading.appliedAt) await applyEvidence(sim);
    return sim;
  }

  reg('override-task', async ({ simId, taskId, points, note }) => {
    const sim0 = store.getSim(simId) ?? fail('No such exam paper.');
    if (sim0.status !== 'graded') fail('Only a graded exam can be adjusted.');
    const task = sim0.tasks.find((t) => t.id === taskId) ?? fail('No such task.');
    const value = Number(points);
    if (!Number.isFinite(value) || value < 0 || value > task.maxPoints) fail(`Points must be between 0 and ${task.maxPoints}.`);
    const sim = await mutateGrading(simId, (g) => {
      const prev = g.taskResults.find((r) => r.taskId === taskId);
      const n = { id: newId(), at: nowIso(), learnerNote: str(note, 1000) || 'Score adjusted by the learner.', previousPoints: scoring.effectiveTaskPoints(prev), newPoints: scoring.clampPoints(value, task.maxPoints), actor: 'learner_override' };
      g.taskResults = g.taskResults.map((r) => (r.taskId === taskId ? { ...r, overridePoints: scoring.clampPoints(value, task.maxPoints), needsReview: false, clarifications: [...r.clarifications, n] } : r));
    });
    return { sim: clientSim(sim) };
  });

  reg('confirm-blank', async ({ simId, taskId, page }) => {
    const sim0 = store.getSim(simId) ?? fail('No such exam paper.');
    if (sim0.status !== 'graded') fail('Only a graded exam can be re-checked.');
    await store.updateSim(simId, (s) => {
      const p = s.solved?.pages.find((x) => x.page === Number(page)) ?? fail('No such page.');
      p.userConfirmedBlankTaskIds = [...new Set([...(p.userConfirmedBlankTaskIds ?? []), taskId])];
      return s;
    });
    const sim = await mutateGrading(simId, (g, s) => {
      g.gradedTaskPageStates = { ...(g.gradedTaskPageStates ?? {}), [taskId]: { ...(g.gradedTaskPageStates?.[taskId] ?? {}), [Number(page)]: 'confirmed_blank' } };
      if (!scoring.taskHasUnresolvedPages({ ...s, grading: g }, taskId)) {
        g.taskResults = g.taskResults.map((r) => (r.taskId === taskId && r.uncertaintyReason?.startsWith('A linked page was') ? { ...r, needsReview: false, uncertaintyReason: undefined } : r));
      }
    });
    return { sim: clientSim(sim) };
  });

  async function applyEvidence(sim) {
    if (!sim.examId) return;
    const entries = scoring.buildEvidenceFromSim(sim);
    const stamp = nowIso();
    await store.updateExam(sim.examId, (e) => { e.evidence = [...(e.evidence ?? []).filter((x) => x.simId !== sim.id), ...entries]; return e; }).catch(() => {});
    await store.updateSim(sim.id, (s) => { if (s.grading) s.grading.appliedAt = s.grading.appliedAt ?? stamp; return s; });
  }
  reg('apply-sim', async ({ simId }) => {
    const sim = store.getSim(simId) ?? fail('No such exam paper.');
    if (sim.status !== 'graded') fail('Only a graded exam can be applied to readiness.');
    if (!sim.examId) fail('This paper is not part of an exam, so there is no readiness to update.');
    await applyEvidence(sim);
    const fresh = store.getSim(simId);
    const exam = store.getExam(sim.examId);
    const entries = scoring.buildEvidenceFromSim(fresh);
    const left = fresh.tasks.filter((t) => t.roadmapNodeId && !entries.some((e) => e.taskId === t.id)).length;
    return { sim: clientSim(fresh), readiness: await readinessFor(exam, simsOf(exam.id)), applied: entries.length, held: left };
  });

  /** What the results page says to do next, from the grading alone (no model): where points were lost, and why. */
  function debrief(sim) {
    const g = sim.grading;
    const exam = sim.examId ? store.getExam(sim.examId) : null;
    const nodeTitle = (id) => exam?.nodes.find((n) => n.id === id)?.title;
    const gaps = [];
    const strengths = [];
    for (const task of sim.tasks) {
      const r = g.taskResults.find((x) => x.taskId === task.id);
      if (!r) continue;
      const pts = scoring.effectiveTaskPoints(r);
      const ratio = task.maxPoints ? pts / task.maxPoints : 0;
      if (r.needsReview) continue;
      if (ratio >= 0.85) { strengths.push({ taskId: task.id, title: nodeTitle(task.roadmapNodeId) || task.title }); continue; }
      const split = r.errorSplit;
      const kind = Object.entries({ conceptual: split.conceptual, execution: split.execution, careless: split.careless, omitted: split.omitted }).sort((a, b) => b[1] - a[1])[0];
      const dominant = kind && kind[1] > 0 ? kind[0] : (r.missClass === 'careless' ? 'careless' : 'execution');
      gaps.push({ taskId: task.id, nodeId: task.roadmapNodeId ?? null, title: nodeTitle(task.roadmapNodeId) || task.title, taskTitle: task.title, points: pts, maxPoints: task.maxPoints, lost: half(task.maxPoints - pts), dominant, advice: ADVICE[dominant] });
    }
    gaps.sort((a, b) => b.lost - a.lost);
    const steps = gaps.slice(0, 3).map((x) => ({ nodeId: x.nodeId, title: x.title, mode: x.dominant === 'conceptual' || x.dominant === 'omitted' ? 'teach' : 'practice', why: `${x.title}: ${x.points}/${x.maxPoints} points, mostly ${x.dominant}. ${x.advice}` }));
    const lines = gaps.map((x) => `- ${x.title} (${x.points}/${x.maxPoints} points, mostly ${x.dominant})`);
    const openingPrompt = gaps.length
      ? `I just took the mock exam "${sim.title}" (${sim.subject}) and lost points on:\n${lines.join('\n')}\n\nHelp me practise these, starting with the topic where I lost the most. One focused problem at a time, and do not give away the method first. If you have a library of this course's past problems, use real ones. After each problem say plainly whether I solved it without hints.`
      : null;
    return { gaps, strengths, steps, openingPrompt, pending: g.taskResults.filter((r) => r.needsReview).length, applied: Boolean(g.appliedAt), canApply: Boolean(sim.examId) };
  }
  const ADVICE = {
    conceptual: 'The underlying idea needs another look: have it taught again, then try a fresh problem.',
    execution: 'The idea is right and the steps slip: practise worked problems step by step.',
    careless: 'Slow down on the small things: signs, units, copying. A final check pass would have saved points.',
    omitted: 'Part of this was left blank: practise getting started, or manage time on it.',
  };

  // ── settings ───────────────────────────────────────────────────────────────────────────────────────────────
  reg('get-settings', async () => store.settings());
  reg('save-settings', async (patch) => {
    const next = {};
    if (['strong', 'cheap', 'vision'].includes(patch.modelSlot)) next.modelSlot = patch.modelSlot;
    if (patch.modelOverride === null || (patch.modelOverride && typeof patch.modelOverride.provider === 'string' && typeof patch.modelOverride.id === 'string')) next.modelOverride = patch.modelOverride === null ? null : { provider: patch.modelOverride.provider, id: patch.modelOverride.id };
    if (typeof patch.timerVisible === 'boolean') next.timerVisible = patch.timerVisible;
    return store.saveSettings(next);
  });
  reg('get-catalog', async () => ctx.inference.catalog());

  // ── workers ────────────────────────────────────────────────────────────────────────────────────────────────
  offs.push(ctx.workers.register({ id: 'plan-v1', instructions: plan.INSTRUCTIONS, resultSchema: plan.RESULT_SCHEMA, validateResult: (result) => plan.validatePlan(result) }));
  offs.push(ctx.workers.register({
    id: 'generate-exam-v1',
    instructions: generate.INSTRUCTIONS,
    resultSchema: generate.RESULT_SCHEMA,
    validateResult: (result, wctx) => generate.validatePaper(result, wctx.input),
    tools: () => [{
      name: 'library_problem',
      label: 'Read a past-paper problem',
      description: 'Read one pastPaperCandidates problem in full: its words, instruction, its picture and, when posted, its solution. Use the exact ref from the list.',
      parameters: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', minLength: 1, maxLength: 300 } } },
      execute: async (_id, input) => {
        const p = await providers.problem(input.ref);
        if (!p) return textResult(`No problem "${input.ref}". Use a ref from pastPaperCandidates.`);
        const head = [`${p.ref} | ${p.kind} | ${p.source} ${p.label}`, p.topics?.length ? `Topics: ${p.topics.join(', ')}` : '', p.instruction ? `Instruction: ${p.instruction}` : '', p.hasAnswer ? 'An answer key or solution is posted (shown below when available).' : 'No answer key is posted: solve it yourself carefully.', '', p.text || '(no text layer: read the picture)'].filter((l) => l !== '').join('\n');
        const content = [{ type: 'text', text: bounded(head, 12_000) }];
        try {
          const q = await providers.picture(p.ref, 'question');
          if (q?.data) content.push({ type: 'image', data: q.data, mimeType: q.mimeType || 'image/png' });
          if (p.hasAnswer) {
            const s = await providers.picture(p.ref, 'solution');
            if (s?.data) content.push({ type: 'text', text: 'Posted solution:' }, { type: 'image', data: s.data, mimeType: s.mimeType || 'image/png' });
          }
        } catch (error) {
          content.push({ type: 'text', text: `(picture unavailable: ${str(error?.message, 120)})` });
        }
        return { content, details: { ref: p.ref } };
      },
    }],
  }));
  const gradeValidate = (result, wctx) => {
    const sim = store.getSim(wctx.input.simId);
    const tasks = sim.tasks.filter((t) => wctx.input.taskIds.includes(t.id));
    const seen = viewed.get(wctx.taskId) ?? new Set();
    const pagesByTask = new Map(Object.entries(wctx.input.required ?? {}).map(([tid, list]) => [tid, list.map((page) => ({ page }))]));
    grade.validateGrading(result, tasks, { viewed: seen, pagesByTask });
  };
  offs.push(ctx.workers.register({ id: 'grade-exam-v1', instructions: grade.INSTRUCTIONS, resultSchema: grade.RESULT_SCHEMA, tools: (wctx) => [viewPageTool(wctx.input.simId, wctx)], validateResult: gradeValidate }));
  offs.push(ctx.workers.register({
    id: 'regrade-task-v1', instructions: grade.INSTRUCTIONS, resultSchema: grade.REGRADE_SCHEMA, tools: (wctx) => [viewPageTool(wctx.input.simId, wctx)],
    validateResult: (result, wctx) => {
      const sim = store.getSim(wctx.input.simId);
      const task = sim.tasks.find((t) => t.id === wctx.input.taskIds[0]);
      const errors = grade.criteriaErrors(task, result?.taskResult);
      const unseen = (wctx.input.required?.[task.id] ?? []).filter((p) => !(viewed.get(wctx.taskId) ?? new Set()).has(p));
      if (unseen.length) errors.push(`Look at page(s) ${unseen.join(', ')} with view_page before grading.`);
      if (errors.length) throw new Error(errors.join('\n'));
    },
  }));

  // ── for the tutor: where the learner stands, never the paper ───────────────────────────────────────────────
  const AGENTS = ['prober', 'teacher', 'practice'];
  offs.push(ctx.registerInstructions({
    agents: AGENTS,
    text: [
      'Exam prep. The learner may be preparing for exams (call exam_status for dates, readiness and the weak topics from their last mock exam).',
      '- A mock exam can be in progress: it is a closed-book test with AI hints locked. Never help with a mock exam that is in progress, never ask for its questions, and say so kindly if they try. exam_status tells you whether one is.',
      '- After a mock exam, practise the topics where points were lost, one focused problem at a time.',
    ].join('\n'),
  }));
  offs.push(ctx.registerTools({
    agents: AGENTS,
    create: () => [{
      name: 'exam_status',
      label: 'Exam status',
      description: "The learner's exams: date, days left, readiness per topic, the next recommended topic, mock exams (and whether one is in progress), and where they lost points in the last graded mock exam. Never contains exam questions, rubrics or solutions.",
      parameters: { type: 'object', additionalProperties: false, properties: { course: { type: 'string', maxLength: 24 } } },
      execute: async (_id, input) => {
        const want = str(input?.course, 24).toUpperCase();
        const exams = store.listExams().filter((e) => e.status !== 'archived' && (!want || e.course === want));
        if (!exams.length) return textResult('No exams are set up in Exam prep.');
        const out = [];
        for (const e of exams) {
          const sims = simsOf(e.id);
          const r = await readinessFor(e, sims);
          const open = sims.find((s) => s.status === 'in_progress' && !s.submittedAt);
          const last = sims.find((s) => s.status === 'graded');
          const lines = [`# ${e.title}${e.course ? ` (${e.course})` : ''}${e.examDate ? `, ${e.examDate}${r.daysRemaining !== null ? `, ${r.daysRemaining} days left` : ''}` : ''}`];
          if (open) lines.push('A MOCK EXAM IS IN PROGRESS (hints locked): do not help with it.');
          const d = r.dimensions;
          lines.push(`Topics checked ${d.scopeCoverage.tested}/${d.scopeCoverage.total}; confident ${d.independentMastery.consolidated}, getting there ${d.independentMastery.provisional}, with hints ${d.independentMastery.withHints}, needs practice ${d.independentMastery.watchpoint}, not started ${d.independentMastery.untested}. Evidence: ${d.evidenceConfidence.level} (${d.evidenceConfidence.reason})`);
          lines.push(`Next: ${r.nextRecommendedReason}`);
          for (const t of r.topics.filter((x) => x.status !== 'untested').slice(0, 14)) lines.push(`- ${e.nodes.find((n) => n.id === t.nodeId)?.title}: ${t.status}${t.dueState !== 'none' ? `, ${t.dueState}` : ''}`);
          if (last) lines.push(`Last mock exam "${last.title}": ${Math.round(last.grading.provisionalRatio * 100)}%.\n${debrief(last).gaps.map((g) => `- lost ${g.lost} on ${g.title} (mostly ${g.dominant})`).join('\n')}`);
          out.push(lines.join('\n'));
        }
        return textResult(bounded(out.join('\n\n'), 12_000));
      },
    }],
  }));

  return () => {
    for (const off of offs) off();
  };
};
