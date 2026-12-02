// Unit tests for next-problem preparation: picking candidates, finding the pose, the prepared slot (read, expiry,
// clean-up) and the preparer with a fake worker service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { pickCandidates, latestPose, readCandidate, createSlots, createPreparer, hardness, whichFor, resultOf, workerDefinition, pruneTasks, checkedOf, MAX_AGE_MS } = require('../src/prepare.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aleph-prepare-'));
const item = (id, kind, topics, extra = {}) => ({ id, course: 'ESC194', kind, source: `S ${kind}`, label: id, doc: `doc-${kind}`, year: 0, seq: 0, rank: 0, topics, text: 'A problem with enough words in it.', instruction: '', assigned: false, listed: '', inScope: true, question: [{}], solution: [{}], answerKind: 'solution', aspect: 0, flags: [], ...extra });

describe('picking the next problem', () => {
  const order = ['Limits', 'Derivatives', 'Integrals'];
  const all = [
    item('lim-tb', 'textbook', ['Limits'], { answerKind: 'book answer' }),
    item('lim-quiz', 'quiz', ['Limits'], { year: 2025 }),
    item('lim-t25', 'test', ['Limits'], { year: 2025 }),
    item('lim-t26', 'test', ['Limits'], { year: 2026 }),
    item('lim-lec', 'lecture', ['Limits']),
    item('der-tb', 'textbook', ['Derivatives'], { answerKind: 'book answer' }),
    item('der-test', 'test', ['Derivatives'], { year: 2026 }),
    item('int-quiz', 'quiz', ['Integrals']),
    item('lim-hw', 'assignment', ['Limits'], { assigned: true, answerKind: '' }),
  ];
  const itemsFor = (topic) => all.filter((i) => i.topics.includes(topic));
  const cur = (id) => all.find((i) => i.id === id);

  it('goes a notch harder on the same topic after a right answer, and a notch easier after a wrong one', () => {
    const { right, wrong } = pickCandidates({ current: cur('lim-quiz'), topicOrder: order, itemsFor });
    assert.equal(right.id, 'lim-t25', 'the next kind up (a test), the earlier of the two');
    assert.equal(wrong.id, 'lim-lec', 'the nearest easier problem');
    assert.notEqual(right.id, wrong.id);
    assert.ok(hardness(cur('lim-t26')) > hardness(cur('lim-t25')), 'a later test is harder');
  });

  it('moves to the next topic when nothing harder is left, and to a similar problem when nothing easier is', () => {
    const top = pickCandidates({ current: cur('lim-t26'), topicOrder: order, itemsFor });
    assert.deepEqual([top.right.topics[0], top.right.id], ['Derivatives', 'der-test'], 'the next topic, at about the same level');
    assert.equal(top.wrong.id, 'lim-t25', 'the nearest easier is the earlier test');
    const bottom = pickCandidates({ current: cur('lim-tb'), topicOrder: order, itemsFor });
    assert.equal(bottom.right.id, 'lim-lec', 'the nearest notch up');
    assert.ok(bottom.wrong, 'a similar problem when none is easier');
    assert.notEqual(bottom.wrong.id, bottom.right.id);
    const last = pickCandidates({ current: cur('int-quiz'), topicOrder: order, itemsFor });
    assert.equal(last.right, null, 'no further topic and nothing else on this one');
    assert.equal(last.wrong, null);
  });

  it('never picks what was posed, graded work without a solution, or a problem with nothing to show', () => {
    const { right, wrong } = pickCandidates({ current: cur('lim-quiz'), topicOrder: order, itemsFor, posed: new Set(['lim-t25', 'lim-lec']) });
    assert.equal(right.id, 'lim-t26');
    assert.equal(wrong.id, 'lim-tb');
    const all2 = pickCandidates({ current: cur('lim-quiz'), topicOrder: order, itemsFor: (t) => [...itemsFor(t), item('blank', 'test', [t], { question: [], text: '' })] });
    for (const c of [all2.right, all2.wrong]) assert.notEqual(c?.id, 'blank');
    for (const posed of [[], ['lim-hw']]) {
      const p = pickCandidates({ current: cur('lim-t26'), topicOrder: order, itemsFor, posed: new Set(posed) });
      assert.notEqual(p.right?.id, 'lim-hw');
      assert.notEqual(p.wrong?.id, 'lim-hw');
    }
  });

  it('prefers a problem with an answer on file, and has nothing for a problem without a topic', () => {
    const a = item('a', 'quiz', ['Limits']);
    const noAnswer = item('t-no', 'test', ['Limits'], { answerKind: '', seq: 1 });
    const answer = item('t-yes', 'test', ['Limits'], { seq: 2 });
    const p = pickCandidates({ current: a, topicOrder: order, itemsFor: () => [noAnswer, answer] });
    assert.equal(p.right.id, 't-yes');
    assert.deepEqual(pickCandidates({ current: item('x', 'quiz', []), topicOrder: order, itemsFor }), { right: null, wrong: null });
  });

  it('maps a partly right result to the easier candidate', () => {
    assert.equal(whichFor('right'), 'right');
    assert.equal(whichFor('partly'), 'wrong');
    assert.equal(whichFor('wrong'), 'wrong');
    assert.deepEqual(['right', 'Partly right', 'wrong', 'solved', 'solvedWithHints', 'movedOn', 'surrendered', 'incorrect', 'x'].map(resultOf), ['right', 'partly', 'wrong', 'right', 'partly', 'wrong', 'wrong', 'wrong', 'wrong']);
  });
});

const mid = (() => {
  let n = 0;
  return () => `m${++n}`;
})();
const pose = (id, libraryId) => ({ id: mid(), role: 'assistant', content: [{ type: 'toolCall', id, name: 'library_problem', arguments: { statement: 's', mode: 'recall', modelSolution: 'm', payload: { libraryId } } }] });
const ack = (id, isError = false) => ({ id: mid(), role: 'toolResult', toolCallId: id, toolName: 'library_problem', isError, details: null, content: [] });
const conclude = (id) => ({ id: mid(), role: 'assistant', content: [{ type: 'toolCall', id, name: 'conclude', arguments: { outcome: 'solved', verdict: 'v' } }] });

describe('the pose in a session', () => {
  it('finds the newest clean library pose and whether it is concluded', () => {
    assert.equal(latestPose([]), null);
    assert.deepEqual(latestPose([pose('p1', 'a'), ack('p1')]), { callId: 'p1', libraryId: 'a', concluded: false });
    assert.equal(latestPose([pose('p1', 'a'), ack('p1', true)]), null, 'a refused pose is not one');
    assert.equal(latestPose([pose('p1', 'a'), ack('p1'), conclude('k1'), ack('k1')]).concluded, true);
    assert.deepEqual(latestPose([pose('p1', 'a'), ack('p1'), conclude('k1'), ack('k1'), pose('p2', 'b'), ack('p2')]), { callId: 'p2', libraryId: 'b', concluded: false });
    const dismissed = [pose('p1', 'a'), ack('p1'), { id: mid(), role: 'custom', customType: 'problem-dismissed', details: {} }];
    assert.equal(latestPose(dismissed).concluded, true);
  });
});

describe('the prepared slot', () => {
  const t0 = Date.parse('2026-12-02T15:00:00Z');
  const slot = (extra = {}) => ({
    poseKey: 'p1',
    createdAt: new Date(t0).toISOString(),
    candidates: {
      right: { libraryId: 'r', status: 'ready', statement: 'S', modelSolution: 'M', source: 'src' },
      wrong: { libraryId: 'w', status: 'pending', taskId: 't' },
    },
    ...extra,
  });
  const read = (s, result, o = {}) => readCandidate(s, result, { now: t0 + 1000, poseKey: 'p1', ...o });

  it('hands over the candidate for the result, and says what is wrong otherwise', () => {
    assert.equal(read(slot(), 'right').status, 'ready');
    assert.equal(read(slot(), 'right').cand.libraryId, 'r');
    assert.equal(read(slot(), 'wrong').status, 'pending');
    assert.equal(read(slot(), 'partly').cand.libraryId, 'w');
    assert.equal(read(null, 'right').status, 'none');
    assert.equal(read(slot({ candidates: { right: null, wrong: null }, reason: 'nothing on this topic' }), 'right').reason, 'nothing on this topic');
    assert.equal(read(slot({ candidates: { right: { libraryId: 'r', status: 'failed', error: 'boom' }, wrong: null } }), 'right').status, 'failed');
  });

  it('ignores a slot of an earlier pose, an expired slot, and a candidate that was posed meanwhile', () => {
    assert.equal(read(slot(), 'right', { poseKey: 'p2' }).status, 'stale', 'a newer problem was posed');
    assert.equal(read(slot(), 'right', { poseKey: '' }).status, 'stale');
    assert.equal(readCandidate(slot(), 'right', { now: t0 + MAX_AGE_MS + 1, poseKey: 'p1' }).status, 'stale', 'expired');
    assert.equal(readCandidate(slot(), 'right', { now: t0 + MAX_AGE_MS - 1, poseKey: 'p1' }).status, 'ready', 'still fresh just before');
    assert.equal(read(slot(), 'right', { posed: new Set(['r']) }).status, 'stale', 'already posed');
  });

  it('stores one file per session and clears those of gone or old sessions', () => {
    const dir = tmp();
    const slots = createSlots(() => dir);
    slots.write('chat_a', slot({ createdAt: new Date(t0).toISOString() }));
    slots.write('chat_b', slot({ createdAt: new Date(t0).toISOString() }));
    slots.write('chat_c', slot({ createdAt: new Date(t0 - 2 * MAX_AGE_MS).toISOString() }));
    assert.equal(slots.read('chat_a').poseKey, 'p1');
    assert.equal(fs.existsSync(path.join(dir, 'prepared', 'chat_a.json')), true);
    assert.equal(slots.read('chat_none'), null);
    const removed = slots.gc((id) => id !== 'chat_b', t0 + 1000);
    assert.equal(removed, 2, 'a deleted session and an expired slot');
    assert.deepEqual(slots.list().map((x) => x.chatId), ['chat_a']);
  });
});

describe('the host\'s task records', () => {
  it('removes finished task records older than their keep time and nothing else', () => {
    const dir = tmp();
    const tasks = path.join(dir, 'tasks');
    fs.mkdirSync(tasks);
    const now = Date.now();
    const put = (name, ageMs) => {
      const f = path.join(tasks, name);
      fs.writeFileSync(f, '{}');
      fs.utimesSync(f, new Date(now - ageMs), new Date(now - ageMs));
    };
    put('old.json', 3 * 24 * 3600_000);
    put('fresh.json', 3600_000);
    put('notes.txt', 30 * 24 * 3600_000);
    assert.equal(pruneTasks(dir, now), 1);
    assert.deepEqual(fs.readdirSync(tasks).sort(), ['fresh.json', 'notes.txt']);
    assert.equal(pruneTasks(path.join(dir, 'nowhere'), now), 0, 'no tasks folder, nothing to do');
  });
});

describe('the worker', () => {
  it('registers a definition whose tool shows the library picture, and rejects a thin result', async () => {
    const lib = { getItem: (id) => (id === 'x' ? item('x', 'test', ['T']) : null), picture: async (it, side) => (side === 'question' ? 'BASE64' : null) };
    const def = workerDefinition(lib);
    assert.equal(def.id, 'prepare-problem');
    const [look] = def.tools({ taskId: 't', input: { libraryId: 'x' }, signal: new AbortController().signal });
    const q = await look.execute('c', { side: 'question' });
    assert.deepEqual(q.content, [{ type: 'image', data: 'BASE64', mimeType: 'image/png' }]);
    assert.match((await look.execute('c', { side: 'solution' })).content[0].text, /no solution picture/);
    const good = { statement: 'Find the derivative of $x^2$.', modelSolution: 'a worked solution that is long enough', checkedAgainst: 'book answer' };
    assert.throws(() => def.validateResult({ ...good, modelSolution: 'short' }), /too short/);
    assert.throws(() => def.validateResult({ ...good, statement: 'ok' }), /statement is missing/);
    assert.throws(() => def.validateResult({ ...good, modelSolution: 'x'.repeat(12001) }), /over 12000/);
    assert.throws(() => def.validateResult({ ...good, checkedAgainst: 'my gut' }), /checkedAgainst/);
    assert.doesNotThrow(() => def.validateResult(good));
    assert.deepEqual(['Solution picture (matched)', 'the book answer', 'own solution only', 'own', 'nothing', ''].map(checkedOf), ['solution picture', 'book answer', 'own solution only', 'own solution only', '', '']);
    // plain keywords only: nothing the Claude Code route would reject a call for
    assert.doesNotMatch(JSON.stringify([def.resultSchema, look.parameters]), /minLength|maxLength|enum|additionalProperties/);
  });
});

describe('the preparer', () => {
  function rig({ model = { provider: 'p', id: 'cheap' }, enabled = true } = {}) {
    const dir = tmp();
    const slots = createSlots(() => dir);
    const items = [item('cur', 'quiz', ['Limits']), item('hard', 'test', ['Limits'], { year: 2026 }), item('easy', 'lecture', ['Limits']), item('hard2', 'test', ['Limits'], { year: 2027 })];
    const library = {
      available: () => true,
      getItem: (id) => items.find((i) => i.id === id) ?? null,
      overview: () => ({ topics: [{ topic: 'Limits' }] }),
      search: ({ topic }) => ({ items: items.filter((i) => i.topics.includes(topic)), total: 0 }),
    };
    const sessions = new Map();
    const started = [];
    const waiting = new Map();
    const cancelled = [];
    const workers = {
      start: (def, o) => {
        const id = `task${started.length + 1}`;
        started.push({ def, ...o, id });
        waiting.set(id, new Promise((resolve) => waiting.set(`${id}:resolve`, resolve)));
        return { id };
      },
      // like the real service: a waiter's own signal stops only the waiter, with an AbortError
      wait: (id, signal) => (signal ? Promise.race([waiting.get(id), new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))]) : waiting.get(id)),
      cancel: (id) => cancelled.push(id),
    };
    const finish = (id, outcome) => waiting.get(`${id}:resolve`)({ id, ...outcome });
    const state = { enabled, model };
    const preparer = createPreparer({ slots, library, workers, learning: { getSession: (id) => sessions.get(id) ?? null }, enabled: () => state.enabled, model: async () => state.model, waitMs: 30 });
    return { slots, sessions, started, cancelled, finish, preparer, state };
  }
  const practice = (messages) => ({ id: 'chat_p', kind: 'practice', messages, settings: undefined });
  const ok = (statement) => ({ status: 'succeeded', result: { statement, modelSolution: `solution of ${statement}, worked in full`, checkedAgainst: 'solution picture' } });
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it('starts one worker per candidate when a library problem is posed, and only once per pose', async () => {
    const { slots, sessions, started, preparer } = rig();
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1')]));
    await preparer.onSettled('chat_p');
    await preparer.onSettled('chat_p');
    await Promise.all([preparer.onSettled('chat_p'), preparer.onSettled('chat_p')]);
    assert.equal(started.length, 2, 'two candidates, started once');
    assert.deepEqual(started.map((s) => s.input.which).sort(), ['right', 'wrong']);
    assert.equal(started[0].purpose, 'background');
    assert.deepEqual(started[0].model, { provider: 'p', id: 'cheap' });
    assert.match(started[0].prompt, /Library problem/);
    const slot = slots.read('chat_p');
    assert.equal(slot.poseKey, 'p1');
    assert.equal(slot.candidates.right.libraryId, 'hard');
    assert.equal(slot.candidates.wrong.libraryId, 'easy');
    assert.equal(slot.candidates.right.status, 'pending');
  });

  it('stores the worker results, and next_problem waits for a candidate that is still being prepared', async () => {
    const { slots, sessions, started, finish, preparer } = rig();
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1'), conclude('k1'), ack('k1')]));
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1')]));
    await preparer.onSettled('chat_p');
    const right = started.find((s) => s.input.which === 'right');
    const wrong = started.find((s) => s.input.which === 'wrong');
    finish(wrong.id, ok('easy statement'));
    await tick();
    assert.equal(slots.read('chat_p').candidates.wrong.status, 'ready');
    // the problem is concluded; the learner asks for the next one while "right" is still running
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1'), conclude('k1'), ack('k1')]));
    const pending = preparer.find('chat_p', 'right');
    finish(right.id, ok('hard statement'));
    const view = await pending;
    assert.equal(view.status, 'ready');
    assert.equal(view.cand.statement, 'hard statement');
    assert.equal(view.cand.checkedAgainst, 'solution picture');
    const partly = await preparer.find('chat_p', 'partly');
    assert.equal(partly.cand.libraryId, 'easy');
  });

  it('says not ready for a failed or unfinished candidate and tries a failed one once more later', async () => {
    const { slots, sessions, started, finish, preparer } = rig();
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1')]));
    await preparer.onSettled('chat_p');
    const right = started.find((s) => s.input.which === 'right');
    finish(right.id, { status: 'failed', error: { code: 'timeout', message: 'timed out' } });
    await tick();
    assert.equal(slots.read('chat_p').candidates.right.status, 'failed');
    assert.equal((await preparer.find('chat_p', 'right')).status, 'failed');
    await preparer.onSettled('chat_p'); // a later settled turn of the same pose
    assert.equal(started.length, 3, 'one retry');
    assert.equal(started[2].requestId.endsWith(':right:2'), true);
    finish(started[2].id, { status: 'failed', error: { code: 'timeout', message: 'again' } });
    await tick();
    await preparer.onSettled('chat_p');
    assert.equal(started.length, 3, 'no more than one retry');
  });

  it('drops what belongs to an earlier pose: cancels its work and starts afresh for the new one', async () => {
    const { slots, sessions, started, cancelled, finish, preparer } = rig();
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1')]));
    await preparer.onSettled('chat_p');
    assert.equal(started.length, 2);
    const first = started.map((s) => s.id);
    sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1'), conclude('k1'), ack('k1'), pose('p2', 'hard'), ack('p2')]));
    await preparer.onSettled('chat_p');
    assert.deepEqual(cancelled.sort(), first.sort(), 'the old pose\'s tasks are cancelled');
    assert.equal(slots.read('chat_p').poseKey, 'p2');
    // a late result of the old pose changes nothing
    finish(first[0], ok('late'));
    await tick();
    assert.notEqual(slots.read('chat_p').candidates.right?.statement, 'late');
    // and the old slot is not served for the new pose
    assert.notEqual((await preparer.find('chat_p', 'right')).cand?.libraryId, 'hard', 'the posed problem is never handed out again');
  });

  it('prepares nothing for a teaching session, a concluded problem, an imported session, the off switch or no model', async () => {
    const r = rig();
    r.sessions.set('chat_t', { id: 'chat_t', kind: 'teach', messages: [pose('p1', 'cur'), ack('p1')] });
    await r.preparer.onSettled('chat_t');
    r.sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1'), conclude('k1'), ack('k1')]));
    await r.preparer.onSettled('chat_p');
    r.sessions.set('chat_aleph_1', practice([pose('p1', 'cur'), ack('p1')]));
    await r.preparer.onSettled('chat_aleph_1');
    assert.equal(r.started.length, 0);
    r.state.enabled = false;
    r.sessions.set('chat_p', practice([pose('p1', 'cur'), ack('p1')]));
    await r.preparer.onSettled('chat_p');
    assert.equal(r.started.length, 0);
    r.state.enabled = true;
    r.state.model = null;
    await r.preparer.onSettled('chat_p');
    assert.equal(r.started.length, 0, 'no model configured: no preparation, and no other model is used');
    const view = await r.preparer.find('chat_p', 'right');
    assert.equal(view.status, 'none');
    assert.match(view.reason, /no model is configured/);
  });
});
