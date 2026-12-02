// The whole flow through the backend handlers with scripted workers: exam -> study plan -> mock exam from past-paper problems ->
// timed run with autosave -> solved-PDF upload -> rubric grading -> clarify/override -> apply to readiness -> debrief.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, describe, it } from 'node:test';
import { MINI_PDF, makeCtx } from './harness.mjs';

const require = createRequire(import.meta.url);
const providers = require('../src/providers.cjs');

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const today = new Date();
const inDays = (n) => { const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const provider = {
  id: 'fake-lib',
  label: 'Fake library',
  courses: () => [{ code: 'ESC194', name: 'Calculus' }],
  topics: () => [{ topic: 'Washers', about: 'solids of revolution', count: 3 }, { topic: 'Series', about: 'convergence', count: 2 }],
  problems: (_course, opts = {}) => [{ id: 'p1', label: 'Q3', kind: 'test', source: 'Midterm 2019', topics: ['Washers'], excerpt: 'Find the volume of the solid', hasAnswer: true, hasPicture: true }].slice(0, opts.limit ?? 10),
  problem: (id) => (id === 'p1' ? { id, label: 'Q3', kind: 'test', source: 'Midterm 2019', topics: ['Washers'], text: 'Find the volume of the solid.', hasAnswer: true, hasPicture: true } : null),
  picture: (_id, side) => ({ mimeType: 'image/png', data: PNG_1PX.toString('base64'), side }),
  examDates: () => [{ title: 'Midterm', date: inDays(10) }],
  practice: () => [{ at: new Date(Date.now() - 20 * 3_600_000).toISOString(), topic: 'Series', outcome: 'right', hints: 0 }],
  mistakes: () => [{ id: 'm1', topic: 'Washers', error: 'swapped R and r' }],
  material: () => [{ name: 'Study map', text: 'Washers and series are coming up.' }],
};

const PLAN = {
  scopeContract: { summary: 'Midterm on volumes and series', includedTopics: ['Washers', 'Series'], excludedTopics: ['Fourier'], permittedAids: ['one aid sheet'] },
  modules: [{ id: 'm1', title: 'Volumes', order: 1 }, { id: 'm2', title: 'Series', order: 2 }],
  nodes: [
    { id: 'washers', moduleId: 'm1', title: 'Washer method', description: 'Volumes of revolution', libraryTopics: ['Washers'] },
    { id: 'series', moduleId: 'm2', title: 'Convergence tests', description: 'Ratio and comparison', libraryTopics: ['Series'], prerequisites: ['washers'] },
    { id: 'taylor', moduleId: 'm2', title: 'Taylor polynomials', description: 'Approximations', optional: true },
  ],
};

const paperFor = (candidate) => ({
  title: 'Midterm mock',
  instructions: 'Closed book.',
  permittedAids: ['one aid sheet'],
  tasks: [
    { title: 'Washer volume', prompt: 'Find the volume of the solid obtained by rotating the region about the x-axis.', maxPoints: 6, estimatedMinutes: 15, nodeId: 'washers', sourceRef: candidate, hiddenRubric: [{ description: 'Sets up the washer integral SECRETRUBRIC', maxPoints: 3 }, { description: 'Evaluates it', maxPoints: 3 }], modelSolution: 'SECRETSOLUTION pi times the integral' },
    { title: 'Series test', prompt: 'Decide whether the series converges and justify.', maxPoints: 4, estimatedMinutes: 10, nodeId: 'series', hiddenRubric: [{ description: 'Chooses a valid test', maxPoints: 2 }, { description: 'Applies it correctly', maxPoints: 2 }], modelSolution: 'Ratio test gives limit 1/2 so it converges.' },
  ],
});

const gradeFor = (sim, wctx, tools) => async () => {
  // The scripted "model" looks at every page it was told about, then grades.
  for (const tid of wctx.input.taskIds) for (const page of wctx.input.required[tid] ?? []) await tools.find((t) => t.name === 'view_page').execute('x', { page });
  return {
    overallFeedback: 'Solid washer setup; the series task needs a justified test.',
    taskResults: sim.tasks.filter((t) => wctx.input.taskIds.includes(t.id)).map((t, i) => ({
      taskId: t.id, awardedPoints: 0, errorSplit: { conceptual: 0, execution: i === 0 ? 1 : 0, careless: 0, omitted: i === 1 ? 4 : 0 }, recognizedWork: (wctx.input.required[t.id] ?? []).length ? 'V = pi * integral (R^2 - r^2) dx' : undefined, needsReview: false, missClass: null,
      criteria: t.hiddenRubric.map((c, k) => ({ criterionId: c.id, awardedPoints: i === 0 ? (k === 0 ? c.maxPoints : c.maxPoints - 1) : 0, status: i === 0 ? (k === 0 ? 'full' : 'partial') : 'missing', feedback: 'graded' })),
      summaryFeedback: i === 0 ? 'Good setup, arithmetic slip at the end.' : 'No work shown.',
    })),
  };
};

describe('exam prep flow', () => {
  const restore = providers.registerProvider(provider);
  after(restore);

  it('runs end to end', async () => {
    let simForGrade;
    const h = makeCtx({
      scripts: {
        'plan-v1': async () => PLAN,
        'generate-exam-v1': async ({ tools, opts }) => {
          // The model reads the candidate it wants (picture + posted solution), then submits.
          const read = await tools.find((t) => t.name === 'library_problem').execute('x', { ref: 'fake-lib|p1' });
          assert.ok(read.content.some((c) => c.type === 'image'), 'the problem picture reaches the model');
          assert.match(opts.prompt, /pastPaperCandidates/);
          assert.match(opts.prompt, /ref="fake-lib\|p1"/);
          assert.match(opts.prompt, /EXCLUDED topics \(DO NOT TEST\): Fourier/);
          return paperFor('fake-lib|p1');
        },
        'grade-exam-v1': async ({ wctx, tools }) => gradeFor(simForGrade, wctx, tools)(),
        'regrade-task-v1': async ({ wctx, tools }) => {
          for (const page of wctx.input.required[wctx.input.taskIds[0]] ?? []) await tools[0].execute('x', { page });
          const t = simForGrade.tasks.find((x) => x.id === wctx.input.taskIds[0]);
          return { taskResult: { taskId: t.id, awardedPoints: 0, errorSplit: { conceptual: 0, execution: 0, careless: 0, omitted: 0 }, needsReview: false, recognizedWork: 'ratio test: limit 1/2 < 1', criteria: t.hiddenRubric.map((c) => ({ criterionId: c.id, awardedPoints: c.maxPoints, status: 'full', feedback: 'with the clarification, correct' })), summaryFeedback: 'Correct after clarification.' } };
        },
      },
    });
    const { call, settle, dataDirectory } = h;
    try {
      // state: providers are reported, nothing set up yet
      let state = await call('state');
      assert.deepEqual(state.providers.map((p) => p.id), ['fake-lib']);
      assert.equal(state.exams.length, 0);
      const info = await call('course-info', { course: 'esc194' });
      assert.equal(info.name, 'Calculus');
      assert.equal(info.dates[0].title, 'Midterm');
      assert.equal(info.topics, 2);

      // exam + study plan (scope contract + roadmap)
      let v = await call('create-exam', { title: 'ESC194 midterm', course: 'ESC194', examDate: inDays(10), scopeText: 'Washers and series, no Fourier.' });
      const examId = v.exam.id;
      v = await call('build-plan', { id: examId });
      assert.ok(v.job, 'the plan is a running job');
      v = await settle(() => call('get-exam', { id: examId }));
      assert.equal(v.job, null);
      assert.equal(v.exam.nodes.length, 3);
      assert.equal(v.exam.scopeContract.excludedTopics[0], 'Fourier');
      assert.equal(v.readiness.daysRemaining, 10);
      assert.equal(v.readiness.dimensions.scopeCoverage.total, 2);
      // provider practice ("Series" solved without hints yesterday) and mistake (Washers) already show up
      assert.equal(v.readiness.dimensions.independentMastery.watchpoint, 1);
      assert.equal(v.readiness.dimensions.activeWatchpoints.count, 1);
      assert.equal(v.readiness.dimensions.independentMastery.provisional, 1);

      // a mock exam from the library; the browser never sees the rubric
      let created = await call('create-sim', { examId, durationMinutes: 40, taskCount: 2 });
      const simId = created.sim.id;
      let { sim } = await settle(() => call('get-sim', { id: simId }).then((r) => ({ ...r, job: r.sim.job })));
      ({ sim } = await call('get-sim', { id: simId }));
      assert.equal(sim.status, 'draft');
      assert.equal(sim.tasks.length, 2);
      assert.equal(sim.tasks[0].hasFigure, true, 'the past-paper figure is stored for the learner');
      const raw = JSON.stringify(await call('get-sim', { id: simId }));
      for (const secret of ['SECRETRUBRIC', 'SECRETSOLUTION', 'hiddenRubric', 'modelSolution']) assert.equal(raw.includes(secret), false, `${secret} must not reach the browser`);
      assert.equal((await call('figure', { simId, taskId: sim.tasks[0].id })).dataUrl.startsWith('data:image/png'), true);
      await assert.rejects(() => call('save-draft', { id: simId, answers: {}, elapsedSeconds: 1 }), /Start the exam first/);

      // start, autosave (older edits never overwrite newer ones), timer never runs backwards
      ({ sim } = await call('start-sim', { id: simId }));
      assert.equal(sim.status, 'in_progress');
      const t1 = sim.tasks[0].id;
      const t2 = sim.tasks[1].id;
      const tNew = new Date(Date.now() + 1000).toISOString();
      const tOld = new Date(Date.now() - 60_000).toISOString();
      await call('save-draft', { id: simId, answers: { [t1]: { text: 'V = pi * int (R^2 - r^2) dx', updatedAt: tNew } }, elapsedSeconds: 120 });
      const saved = await call('save-draft', { id: simId, answers: { [t1]: { text: 'stale text', updatedAt: tOld }, [t2]: { text: 'ratio test', flagged: true, updatedAt: tNew } }, elapsedSeconds: 30 });
      assert.equal(saved.elapsedSeconds, 120);
      ({ sim } = await call('get-sim', { id: simId }));
      assert.equal(sim.answers[t1].text, 'V = pi * int (R^2 - r^2) dx');
      assert.equal(sim.answers[t2].flagged, true);

      // the tutor tool says an exam is in progress and never contains the paper
      const tool = h.ctx.toolContributions[0].create().find((t) => t.name === 'exam_status');
      const status = (await tool.execute('x', {})).content[0].text;
      assert.match(status, /MOCK EXAM IS IN PROGRESS/);
      for (const secret of ['SECRETRUBRIC', 'SECRETSOLUTION', 'Washer volume', 'Find the volume']) assert.equal(status.includes(secret), false);

      // solved paper: a PDF in chunks (page 1 has text, page 2 is blank) and a photo
      const pdf = MINI_PDF();
      const half = Math.ceil(pdf.length / 2);
      let up = await call('upload-chunk', { simId, uploadId: 'u1', index: 0, total: 2, name: 'solved.pdf', data: pdf.subarray(0, half).toString('base64') });
      assert.equal(up.done, false);
      up = await call('upload-chunk', { simId, uploadId: 'u1', index: 1, total: 2, name: 'solved.pdf', data: pdf.subarray(half).toString('base64') });
      assert.equal(up.done, true);
      assert.equal(up.sim.solved.pages.length, 2);
      assert.equal(up.sim.solved.pages[0].matchSource, 'text_match', '"Task 1" in the text layer links page 1 to task 1');
      assert.deepEqual(up.sim.solved.pages[0].taskIds, [t1]);
      assert.equal(up.sim.solved.pages[1].classification, 'empty');
      assert.deepEqual(up.sim.solved.pages[1].taskIds, [], 'a blank page stays unlinked');
      await assert.rejects(() => call('upload-chunk', { simId, uploadId: 'u2', index: 0, total: 1, name: 'x.txt', data: Buffer.from('hello').toString('base64') }), /Only PDF files and PNG/);
      up = await call('upload-chunk', { simId, uploadId: 'u3', index: 0, total: 1, name: 'photo.png', data: PNG_1PX.toString('base64') });
      assert.equal(up.sim.solved.pages.length, 3);
      assert.equal(up.sim.solved.pages[2].taskIds.length, 1, 'a photo is placed by order');
      const photoPage = up.sim.solved.pages[2].page;
      let pageImg = await call('page-image', { simId, page: photoPage });
      assert.match(pageImg.dataUrl, /^data:image\/png;base64,/);
      await call('set-page', { simId, page: photoPage, taskIds: [t2] });
      ({ sim } = await call('get-sim', { id: simId }));
      assert.deepEqual(sim.solved.pages[2].taskIds, [t2]);
      assert.equal(sim.solved.pages[2].matchSource, 'manual');

      // submit: grading runs as a job; the paper stays hidden until it is graded
      simForGrade = h.ctx && JSON.parse(fs.readFileSync(path.join(dataDirectory, 'sims', `${simId}.json`), 'utf8'));
      const submitted = await call('submit-sim', { id: simId });
      assert.ok(submitted.sim.job);
      assert.equal(JSON.stringify(submitted).includes('SECRETRUBRIC'), false);
      await assert.rejects(() => call('save-draft', { id: simId, answers: {} }), /submitted exam cannot change/);
      ({ sim } = await settle(() => call('get-sim', { id: simId }).then((r) => ({ ...r, job: r.sim.job }))));
      ({ sim } = await call('get-sim', { id: simId }));
      assert.equal(sim.status, 'graded');
      assert.equal(sim.grading.taskResults.length, 2);
      assert.equal(sim.grading.taskResults[0].recognizedWork.includes('pi'), true);
      assert.equal(sim.grading.totalMaxPoints, 10);
      assert.equal(sim.grading.totalAwardedPoints, 5, '3 + 2 of 6 on task 1, nothing on task 2');
      assert.equal(sim.grading.gradedTaskPageStates[t1][1], 'included');
      assert.equal(sim.grading.gradedTaskPageStates[t2][photoPage], 'included');
      assert.ok(sim.debrief.gaps.length >= 1);
      assert.match(sim.debrief.openingPrompt, /lost points on/);
      assert.equal(sim.debrief.applied, false);

      // not applied yet: readiness unchanged except that the mock exam counts as simulation proof
      v = await call('get-exam', { id: examId });
      assert.equal(v.readiness.dimensions.examSimulationProof.completedCount, 1);
      assert.equal(v.readiness.dimensions.examSimulationProof.latestScoreRatio, 0.5);

      // clarify task 2 (the learner explains), then override task 1 by hand
      await call('clarify-task', { simId, taskId: t2, note: 'My note on the back of page 3 says: ratio test, limit 1/2 < 1.' });
      ({ sim } = await settle(() => call('get-sim', { id: simId }).then((r) => ({ ...r, job: r.sim.job }))));
      ({ sim } = await call('get-sim', { id: simId }));
      const r2 = sim.grading.taskResults.find((r) => r.taskId === t2);
      assert.equal(r2.awardedPoints, 4);
      assert.equal(r2.clarifications[0].actor, 'ai_reevaluator');
      await assert.rejects(() => call('override-task', { simId, taskId: t1, points: 99 }), /between 0 and 6/);
      ({ sim } = await call('override-task', { simId, taskId: t1, points: 6, note: 'The final arithmetic was right.' }));
      assert.equal(sim.grading.totalAwardedPoints, 10);

      // apply to readiness: evidence is written, topics move, the debrief marks it applied
      const applied = await call('apply-sim', { simId });
      assert.equal(applied.applied, 2);
      assert.equal(applied.sim.debrief.applied, true);
      const stateById = Object.fromEntries(applied.readiness.topics.map((t) => [t.nodeId, t]));
      // Washers: open provider mistake keeps it a weak spot even after a perfect (adjusted, so not independent) task
      assert.equal(stateById.washers.status, 'watchpoint');
      assert.equal(stateById.series.status, 'provisional_independent', 'practice 20 h ago + exam now are within 24 h: one spaced proof');
      assert.ok(applied.readiness.dimensions.evidenceConfidence.totalEvidenceCount >= 2);
      // a second apply is idempotent
      const again = await call('apply-sim', { simId });
      v = await call('get-exam', { id: examId });
      assert.equal(v.exam.evidenceCount, 2);
      assert.equal(again.applied, 2);

      // cleanup paths
      await assert.rejects(() => call('delete-exam', { id: 'nope' }), /No such exam/);
      await call('delete-sim', { id: simId });
      v = await call('get-exam', { id: examId });
      assert.equal(v.sims.length, 0);
      assert.equal(v.exam.evidenceCount, 0, 'deleting a paper removes the evidence it produced');
    } finally {
      h.stop();
      fs.rmSync(dataDirectory, { recursive: true, force: true });
    }
  });

  it('works with no provider at all, and with the template paper (no model)', async () => {
    restore();
    const h = makeCtx({ scripts: { 'plan-v1': async () => PLAN } });
    try {
      assert.deepEqual((await h.call('state')).providers, []);
      let v = await h.call('create-exam', { title: 'Physics final', subject: 'Physics', examDate: inDays(30), scopeText: 'Mechanics.', materials: [{ name: 'notes.md', text: '# Mechanics\nNewton.' }] });
      assert.equal(v.exam.materials.length, 1);
      assert.equal(v.exam.course, '');
      v = await h.call('build-plan', { id: v.exam.id });
      v = await h.settle(() => h.call('get-exam', { id: v.exam.id }));
      assert.equal(v.exam.nodes.length, 3);
      assert.equal(h.log[0].opts.prompt.includes('Newton.'), true, 'the material is in the plan prompt');
      const { sim } = await h.call('create-sim', { examId: v.exam.id, templateOnly: true, taskCount: 2, durationMinutes: null });
      const full = (await h.call('get-sim', { id: sim.id })).sim;
      assert.equal(full.tasks.length, 2);
      assert.equal(full.durationMinutes, null);
      assert.equal(full.status, 'draft');
      assert.equal(h.log.filter((l) => l.id === 'generate-exam-v1').length, 0, 'no model call for a template paper');
    } finally {
      h.stop();
      fs.rmSync(h.dataDirectory, { recursive: true, force: true });
      providers.registerProvider(provider);
    }
  });

  it('refuses honestly: no vision model for handwritten pages, no plan input, failed jobs leave the exam open', async () => {
    const models = { models: [{ provider: 'mock', id: 'text', input: ['text'], supportedLevels: [] }], slots: { strong: { model: { provider: 'mock', id: 'text' } }, cheap: null, vision: null } };
    const h = makeCtx({ models, scripts: { 'generate-exam-v1': async () => { throw new Error('model said no'); } } });
    try {
      let v = await h.call('create-exam', { title: 'Empty' });
      await assert.rejects(() => h.call('build-plan', { id: v.exam.id }), /Describe what the exam covers/);
      const { sim } = await h.call('create-sim', { examId: v.exam.id });
      const failed = await h.settle(() => h.call('get-sim', { id: sim.id }).then((r) => ({ ...r, job: r.sim.job })));
      assert.match(failed.job.error, /model said no/);
      assert.equal(failed.sim.status, 'draft');
      assert.equal(failed.sim.tasks.length, 0);
      await assert.rejects(() => h.call('start-sim', { id: sim.id }), /no tasks/);
      await h.call('dismiss-job', { simId: sim.id });
      assert.equal((await h.call('get-sim', { id: sim.id })).sim.job, null);
      // a vision-less model cannot be asked to read pages
      const t = await h.call('create-sim', { examId: v.exam.id, templateOnly: true });
      await h.call('start-sim', { id: t.sim.id });
      const pdf = MINI_PDF();
      await h.call('upload-chunk', { simId: t.sim.id, uploadId: 'a', index: 0, total: 1, name: 's.pdf', data: pdf.toString('base64') });
      await h.call('submit-sim', { id: t.sim.id });
      const after = await h.settle(() => h.call('get-sim', { id: t.sim.id }).then((r) => ({ ...r, job: r.sim.job })));
      assert.match(after.job.error, /needs a model that accepts images/);
      assert.equal(after.sim.status, 'in_progress', 'a failed grading never locks the exam or leaks the rubric');
      assert.equal(JSON.stringify(after).includes('hiddenRubric'), false);
    } finally {
      h.stop();
      fs.rmSync(h.dataDirectory, { recursive: true, force: true });
    }
  });
});
