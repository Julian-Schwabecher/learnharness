// Unit tests for the aleph-bridge backend modules, on synthetic data in a temp folder (no real vault or library).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { createMistakes, INTERVAL_DAYS } = require('../src/mistakes.cjs');
const { createPractice } = require('../src/practice.cjs');
const { createVault, sections } = require('../src/vault.cjs');
const { createLibrary, withheld } = require('../src/library.cjs');
const { deadlinesFor, plainSchema } = require('../src/hub.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aleph-bridge-'));
const DAY = 86_400_000;

describe('mistakes', () => {
  it('re-tests after 1, 7 and 21 days and retires after 3 separate sessions', () => {
    const dir = tmp();
    const m = createMistakes(() => dir);
    const t0 = Date.parse('2026-12-01T15:00:00');
    const { entry } = m.add({ course: 'esc194', topic: 'Washers', problem: 'outer radius', error: 'swapped R and r' }, t0);
    assert.equal(entry.id, 'm1');
    assert.equal(entry.course, 'ESC194');
    assert.equal(m.due('ESC194', t0).dueCount, 0, 'not due the same day');
    assert.equal(m.due('ESC194', t0 + DAY).dueCount, 1, 'due the next day');
    let x = m.result('m1', true, 'chat_a', t0 + DAY);
    assert.equal(new Date(x.due).getDate(), new Date(t0 + DAY + INTERVAL_DAYS[1] * DAY).getDate());
    x = m.result('m1', true, 'chat_a', t0 + 8 * DAY);
    assert.equal(x.sessions.length, 1, 'same session counts once');
    x = m.result('m1', true, 'chat_b', t0 + 9 * DAY);
    x = m.result('m1', true, 'chat_c', t0 + 30 * DAY);
    assert.ok(x.retired, 'retired after 3 sessions');
    x = m.result('m1', false, 'chat_d', t0 + 31 * DAY);
    assert.equal(x.retired, undefined, 'a miss brings it back');
    assert.equal(x.streak, 0);
  });

  it('updates the same open problem instead of duplicating it, and refuses a re-test as a new entry', () => {
    const dir = tmp();
    const m = createMistakes(() => dir);
    m.add({ course: 'PHY180', topic: 'a', problem: 'Same  problem', error: 'e1' });
    const r = m.add({ course: 'PHY180', topic: 'a', problem: 'same problem', error: 'e2' });
    assert.equal(r.updated, true);
    assert.equal(m.list('PHY180').length, 1);
    assert.throws(() => m.add({ course: 'PHY180', topic: 'a', problem: 'x', error: 'y', source: 're-test of m1' }), /re-test of m1/);
    assert.throws(() => m.add({ course: 'physics', topic: 'a', problem: 'x', error: 'y' }), /not a course code/);
  });
});

describe('practice', () => {
  it('applies amend lines and tallies by topic, newest first', () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'practice.jsonl'),
      [
        { at: '2026-11-01T00:00:00Z', course: 'ESC194', topic: 'Limits', problem: 'p1', result: 'wrong' },
        { at: '2026-11-02T00:00:00Z', course: 'ESC194', topic: 'Limits', problem: 'p2', result: 'right' },
        { amend: '2026-11-01T00:00:00Z', result: 'partly' },
        { at: '2026-11-03T00:00:00Z', course: 'PHY180', topic: 'Torque', problem: 'p3', result: 'right' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\nnot json\n',
    );
    const p = createPractice(() => dir);
    const h = p.history('esc194');
    assert.equal(h.total, 2);
    assert.deepEqual(h.recent.map((r) => r.problem), ['p2', 'p1']);
    assert.deepEqual(h.topics[0], { topic: 'Limits', right: 1, partly: 1, wrong: 0, other: 0, last: '2026-11-02T00:00:00Z' });
    p.log({ course: 'ESC194', topic: 'Limits', problem: 'p4', result: 'right' }, Date.parse('2026-11-04T00:00:00Z'));
    assert.equal(p.history('ESC194').total, 3);
  });
});

describe('vault', () => {
  it('reads study maps, their sections and lesson notes', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'Courses', 'ESC194', 'Lessons'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Courses', 'ESC194 Calculus I.md'), '---\ncourse: ESC194\nupdated: 2026-11-29\n---\n# ESC194\nintro\n## Where the course is\nL30\n## Coming up\n| a | b |\n### sub\nmore\n');
    fs.writeFileSync(path.join(root, 'Courses', 'Overview.md'), '# not a course');
    fs.writeFileSync(path.join(root, 'Courses', 'ESC194', 'Lessons', 'ESC194 2026-11-02.md'), '---\ntopic: Riemann sums\ndate: 2026-11-02\n---\nbody about sums');
    fs.writeFileSync(path.join(root, 'Courses', 'ESC194', 'Lessons', 'ESC194 2026-11-03.md'), '---\ntopic: FTC\ndate: 2026-11-03\n---\nbody');
    const v = createVault(() => root);
    assert.deepEqual(v.courses().map((c) => [c.code, c.name]), [['ESC194', 'Calculus I']]);
    const map = v.studyMap('esc194');
    assert.equal(map.meta.updated, '2026-11-29');
    assert.deepEqual(map.sections.map((s) => s.title), ['', 'Where the course is', 'Coming up']);
    assert.match(v.mapSection('ESC194', 'coming').text, /### sub/);
    assert.deepEqual(v.notes('ESC194').map((n) => n.name), ['ESC194 2026-11-03', 'ESC194 2026-11-02']);
    assert.deepEqual(v.notes('ESC194', 'sums').map((n) => n.topic), ['Riemann sums']);
    assert.equal(v.note('ESC194', '2026-11-03').topic, 'FTC');
    assert.equal(sections('no headings').length, 1);
  });
});

describe('library', () => {
  it('searches with the phrase/all/any fallbacks, leaves graded work out unless asked, and reads items', () => {
    const dir = tmp();
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'index.sqlite'));
    db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, course TEXT NOT NULL, kind TEXT NOT NULL, source TEXT, label TEXT, doc TEXT, year INTEGER, seq INTEGER, rank INTEGER, topics TEXT, text TEXT, instruction TEXT, assigned INTEGER, listed TEXT, in_scope INTEGER, question TEXT, solution TEXT, answer_kind TEXT, aspect REAL, flags TEXT);
      CREATE TABLE item_topics (id TEXT NOT NULL, course TEXT NOT NULL, topic TEXT NOT NULL, PRIMARY KEY (id, topic));
      CREATE TABLE course_topics (course TEXT NOT NULL, topic TEXT NOT NULL, ord INTEGER NOT NULL, about TEXT, PRIMARY KEY (course, topic));
      CREATE VIRTUAL TABLE item_text USING fts5(id UNINDEXED, course UNINDEXED, body, tokenize = 'porter unicode61');`);
    const add = (id, text, extra = {}) => {
      const row = { id, course: 'PHY180', kind: 'test', source: 'T', label: id, doc: 'd', year: 2025, seq: 1, rank: 1, topics: '["Energy"]', text, instruction: '', assigned: 0, listed: '', in_scope: 1, question: '[]', solution: '[]', answer_kind: 'solution', aspect: 0, flags: '[]', ...extra };
      db.prepare(`INSERT INTO items VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
      db.prepare('INSERT INTO item_text VALUES (?, ?, ?)').run(id, 'PHY180', text);
      db.prepare('INSERT INTO item_topics VALUES (?, ?, ?)').run(id, 'PHY180', 'Energy');
    };
    add('a', 'A block slides down a frictionless incline');
    add('b', 'A pendulum swings; find the incline of nothing');
    add('c', 'Graded block incline homework', { assigned: 1, answer_kind: '' });
    db.prepare('INSERT INTO course_topics VALUES (?, ?, ?, ?)').run('PHY180', 'Energy', 1, 'work and energy');
    db.close();
    const lib = createLibrary({ dir: () => dir, cacheDir: () => path.join(dir, 'cache') });
    assert.equal(lib.available(), true);
    // the phrase "block incline" is only in graded work, which is left out: all the words then find a
    assert.deepEqual(lib.search({ course: 'phy180', query: 'block incline' }).items.map((i) => i.id), ['a'], 'falls back to all words');
    assert.deepEqual(lib.search({ course: 'PHY180', query: 'block incline', includeAssigned: true }).items.map((i) => i.id), ['c'], 'phrase first, graded work when asked');
    assert.deepEqual(lib.search({ course: 'PHY180', query: 'pendulum incline' }).items.map((i) => i.id), ['b']);
    assert.equal(lib.search({ course: 'PHY180', query: 'block', includeAssigned: true }).total, 2);
    assert.equal(lib.search({ course: 'PHY180', query: 'block' }).total, 1, 'graded work only when asked');
    const c = lib.getItem('c');
    assert.equal(withheld(c), true);
    assert.equal(withheld(lib.getItem('a')), false);
    assert.equal(lib.overview('PHY180').topics[0].count, 3);
    lib.close();
  });
});

describe('hub helpers', () => {
  it("cuts the deadline list to one course's lines, keeping their headings", () => {
    const text = '# Due in the next 21 days\nAs of Wed.\n\n## Overdue\n- **Mon** · ESC101 · x — assignment\n\n## Coming up\n- **Thu** · PHY180 · Homework 10 — quiz\n- **Fri** · ESC194 · Final — test';
    const cut = deadlinesFor(text, 'phy180');
    assert.match(cut, /Homework 10/);
    assert.match(cut, /## Coming up/);
    assert.doesNotMatch(cut, /ESC101|ESC194|## Overdue/);
  });

  it('reduces an MCP input schema to plain keywords', () => {
    const s = plainSchema({ $schema: 'x', type: 'object', properties: { days: { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null, description: 'd' }, course: { type: ['string', 'null'] } }, required: ['days', 'gone'], additionalProperties: false });
    assert.deepEqual(s, { type: 'object', properties: { days: { type: 'integer', description: 'd' }, course: { type: 'string' } }, required: ['days'] });
  });
});

describe('exam-prep provider', () => {
  const { createExamProvider, offerExamProvider, examDatesFrom, REGISTRY } = require('../src/exam-provider.cjs');

  it('reads exam-like lines out of the hub deadline list with ISO dates, for one course', () => {
    const text = '# Due\nAs of Wed Dec 2 02:14 (Toronto).\n\n## Coming up\n- **Thu Dec 3 23:59** · PHY180 · Homework 10 — quiz · to do · tomorrow\n- **Wed Dec 16 09:00** · ESC194 · Midterm 2 — test · from syllabus.yaml · in 2 weeks\n- **Mon Jan 11** · ESC194 · Final Exam — exam · in 6 weeks\n- **Thu Dec 17 14:00–16:30** · ESC194 · Final exam — test · from syllabus.yaml · in 15 days\n- **Fri Dec 4** · ESC180 · Project demo — assignment\n- **Mon Nov 2 22:00** · ESC194 · Midterm 1 — test · overdue\n- **Fri Dec 18** · ESC194 · Midterm Regrade Request — assignment';
    const out = examDatesFrom(text, 'esc194', new Date('2026-12-02T10:00:00'));
    assert.deepEqual(out, [{ title: 'Midterm 2', date: '2026-12-16' }, { title: 'Final Exam', date: '2027-01-11' }, { title: 'Final exam', date: '2026-12-17' }], 'a time range after the day is read too');
    assert.deepEqual(examDatesFrom(text, 'PHY180', new Date('2026-12-02T10:00:00')), [], 'a quiz is not an exam');
  });

  it('offers library problems with graded work left out, pictures only for what may be shown, and withdraws on cleanup', async () => {
    const items = {
      a: { id: 'a', label: 'Q1', kind: 'test', source: 'Midterm', topics: ['Energy'], text: 'A block', instruction: '', answerKind: 'solution', question: [{}], solution: [{}], assigned: false },
      c: { id: 'c', label: 'Q2', kind: 'test', source: 'HW', topics: ['Energy'], text: 'Graded', instruction: '', answerKind: '', question: [{}], solution: [], assigned: true },
    };
    const library = {
      available: () => true,
      overview: () => ({ topics: [{ topic: 'Energy', about: 'work', count: 2 }] }),
      search: () => ({ items: Object.values(items), total: 2 }),
      getItem: (id) => items[id] ?? null,
      picture: async (it, side) => (side === 'solution' && !it.solution.length ? null : 'QUJD'),
    };
    const p = createExamProvider({
      library,
      vault: { courses: () => [{ code: 'PHY180', name: 'Physics' }], studyMap: () => ({ sections: [{ title: 'Coming up', text: 'Test' }] }) },
      hub: {},
      mistakes: { list: () => [{ id: 'm1', course: 'PHY180', topic: 'Energy', error: 'sign', due: 'x', retired: false }, { id: 'm2', topic: 'Energy', error: 'old', retired: '2026-01-01' }] },
      practice: { records: () => [{ at: '2026-12-01T10:00:00Z', course: 'PHY180', topic: 'Energy', result: 'right', hints: 0 }, { at: '2026-12-01T11:00:00Z', course: 'ESC194', topic: 'x', result: 'wrong' }] },
      deadlines: async () => '',
    });
    assert.deepEqual(p.courses(), [{ code: 'PHY180', name: 'Physics' }]);
    assert.deepEqual(p.problems('PHY180', {}).map((x) => x.id), ['a'], 'graded work without a posted solution is never offered');
    assert.equal(p.problem('c'), null);
    assert.equal(p.problem('a').hasSolutionPicture, true);
    assert.deepEqual(await p.picture('a', 'solution'), { mimeType: 'image/png', data: 'QUJD' });
    assert.equal(await p.picture('c', 'question'), null);
    assert.deepEqual(p.mistakes('PHY180').map((m) => m.id), ['m1'], 'retired mistakes are not open');
    assert.deepEqual(p.practice('PHY180'), [{ at: '2026-12-01T10:00:00Z', topic: 'Energy', outcome: 'right', hints: 0 }]);
    assert.match(p.material('PHY180')[0].text, /Coming up/);
    const off = offerExamProvider(p);
    assert.equal(globalThis[REGISTRY].get('aleph-bridge'), p);
    off();
    assert.equal(globalThis[REGISTRY].has('aleph-bridge'), false);
  });
});
