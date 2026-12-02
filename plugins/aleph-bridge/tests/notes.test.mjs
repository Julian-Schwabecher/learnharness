// Unit tests for the lesson-note writer: rendering a session, finding its course, naming and owning files, writing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { renderNote, detectCourse, folderCourseOf, noteName, shortTitle, dateOf, ownedBy, claimFile, createNotes, posedLibraryIds } = require('../src/notes.cjs');
const { createVault } = require('../src/vault.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aleph-notes-'));
let n = 0;
const mid = () => `msg_${++n}`;
const user = (text) => ({ id: mid(), role: 'user', content: text, timestamp: 1 });
const asst = (...content) => ({ id: mid(), role: 'assistant', content, stopReason: 'toolUse', timestamp: 1 });
const text = (t) => ({ type: 'text', text: t });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const res = (toolCallId, toolName, details = null, extra = {}) => ({ id: mid(), role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text: 'ok' }], details, isError: false, timestamp: 1, ...extra });
const marker = (customType, details, content = '') => ({ id: mid(), role: 'custom', customType, content, display: true, details, timestamp: 1 });
const session = (messages, extra = {}) => ({ id: 'chat_1', title: 'Limit laws', createdAt: '2026-12-02T15:00:00', updatedAt: '2026-12-02T16:00:00', kind: 'teach', messages, ...extra });

const QUIZ_ARGS = { question: 'What is $\\lim_{x\\to 2} x^2$?', options: [{ label: '2', value: 'a' }, { label: '4', value: 'b' }], correctAnswer: 'b', explanation: 'SECRET-EXPLANATION', details: 'Think about continuity.' };

describe('rendering a session', () => {
  it('writes the learner and the tutor as callouts, with front matter in the old notes style', () => {
    const rec = session([user('Teach me limits'), asst(text('A limit is a **value** a function approaches.'), call('c1', 'send_to_user', { message: 'More in a second.' }), call('c2', 'course_context', { course: 'ESC194' }))]);
    const { markdown, hasContent } = renderNote(rec, { course: 'ESC194' });
    assert.equal(hasContent, true);
    assert.match(markdown, /^---\ntopic: "Limit laws"\ndate: 2026-12-02\ntags: \[lesson\]\nstatus: in-progress\ncourse: ESC194\nkind: teach\nsource: learnharness\nchat: chat_1\n---\n# Limit laws\n/);
    assert.match(markdown, /> \[!quote\] YOU\n\nTeach me limits/);
    assert.match(markdown, /> \[!abstract\] CLAUDE\n\nA limit is a \*\*value\*\* a function approaches\.\n\nMore in a second\./, 'prose and send_to_user share one run');
    assert.doesNotMatch(markdown, /course_context|ESC194\n\n/, 'tool calls are not rendered');
    assert.equal(ownedBy(markdown, 'chat_1'), true);
    assert.equal(ownedBy(markdown, 'chat_2'), false);
  });

  it('keeps a quiz answer key and explanation back until the question is answered', () => {
    const open = session([user('go'), asst(call('q1', 'quiz', QUIZ_ARGS))]);
    const pending = renderNote(open).markdown;
    assert.match(pending, /> \[!question\] Quiz\n> What is \$\\lim_\{x\\to 2\} x\^2\$\?\n>\n> Think about continuity\.\n>\n> - 2\n> - 4\n\n\^q-/);
    assert.doesNotMatch(pending, /SECRET-EXPLANATION|Correct answer|correctAnswer/);
    const answered = session([
      user('go'),
      asst(call('q1', 'quiz', QUIZ_ARGS)),
      res('q1', 'quiz', { kind: 'quiz', questionText: QUIZ_ARGS.question, options: [{ index: 1, label: '2' }, { index: 2, label: '4' }], answers: [{ index: 1, label: '2', value: 'a' }], dontKnow: false, correct: false, correctIndices: [2], explanation: 'SECRET-EXPLANATION', confidence: 80, thinking: 'I guessed' }),
    ]);
    const md = renderNote(answered).markdown;
    assert.match(md, /> \[!question\] Quiz\n> What is[^\n]*\n>\n> Think about continuity\.\n>\n> 1\. 2\n> 2\. 4/);
    assert.match(md, /> \[!failure\] Quiz — incorrect ✗\n> Your answer: 1\. 2\nCorrect answer|> \[!failure\] Quiz — incorrect ✗\n> Your answer: 1\. 2\n> Correct answer: 2\. 4/);
    assert.match(md, /SECRET-EXPLANATION/);
    assert.match(md, /\*\*Thinking:\*\* I guessed/);
    assert.match(md, /How sure: 80%/);
  });

  it("leaves the Courses page's hint to the tutor out of the learner's words, and adds thinking while reading", () => {
    const md = renderNote(
      session([
        user('what does torque measure?\n\n(Course: PHY180. Start with course_context.)'),
        asst(call('q1', 'quiz', QUIZ_ARGS)),
        res('q1', 'quiz', { kind: 'quiz', questionText: 'Q?', options: [{ index: 1, label: 'a' }], answers: [{ index: 1, label: 'a', value: 'a' }], dontKnow: false, correct: true, correctIndices: [1], explanation: 'because', readingThinking: 'the lever arm matters' }),
      ]),
    ).markdown;
    assert.match(md, /> \[!quote\] YOU\n\nwhat does torque measure\?\n\n\n/);
    assert.doesNotMatch(md, /Start with course_context/);
    const titled = renderNote(session([user('x'), asst(text('y'))], { title: 'what does torque measure? (Course: PHY180. Start with…' })).markdown;
    assert.match(titled, /^---\ntopic: "what does torque measure\?"\n/);
    assert.match(titled, /\n# what does torque measure\?\n/);
    assert.match(md, /> \[!success\] Quiz — correct ✓\n> Your answer: 1\. a\n> Correct answer: 1\. a\n>\n> because\n>\n> \*\*Thinking while reading:\*\* the lever arm matters/);
  });

  it("renders a skipped quiz and an \"I don't know\"", () => {
    const base = { kind: 'quiz', questionText: 'Q?', options: [], answers: [], correct: undefined };
    const a = renderNote(session([user('x'), asst(call('q1', 'quiz', QUIZ_ARGS)), res('q1', 'quiz', { ...base, dismissed: true, dontKnow: false })])).markdown;
    assert.match(a, /> \[!warning\] Quiz — cancelled\n> \(skipped\)/);
    const b = renderNote(session([user('x'), asst(call('q1', 'quiz', QUIZ_ARGS)), res('q1', 'quiz', { ...base, dontKnow: true })])).markdown;
    assert.match(b, /> \[!question\] Answer — I don't know\n> Your answer: I don't know/);
  });

  it('shows a posed library problem without its solution, and the solution and verdict only after conclude', () => {
    const args = { statement: 'Find $\\int_0^1 x\\,dx$.', mode: 'recall', modelSolution: 'HIDDEN-SOLUTION: $\\tfrac12$', payload: { libraryId: 'esc194-t2:Q1' } };
    const pose = [
      user('Practise'),
      asst(text('Here is one.'), call('p1', 'library_problem', args)),
      res('p1', 'library_problem', { pluginProblem: { problemId: 'x', input: args } }),
    ];
    const lookup = (id) => (id === 'esc194-t2:Q1' ? { source: 'Midterm Test 2', label: 'Q1' } : null);
    const before = renderNote(session(pose, { kind: 'practice' }), { lookup }).markdown;
    assert.match(before, /> \[!question\] Problem\n> Find \$\\int_0\^1 x\\,dx\$\.\n\n\^q-/);
    assert.match(before, /> \[!info\] Figure\n> Midterm Test 2 Q1/);
    assert.doesNotMatch(before, /HIDDEN-SOLUTION/, 'the model solution waits for the conclusion');

    const worked = [
      ...pose,
      marker('practice-thinking', { problemCallId: 'p1', text: 'integral of x is x^2/2' }, 'Your thinking:\nx'),
      marker('plugin-problem-submission', { kind: 'plugin-problem-submission', submission: '1/2', thinking: 'evaluate at 1' }),
      asst(text('Right.'), call('k1', 'conclude', { outcome: 'solvedWithHints', verdict: 'Correct, after a hint.', rung: 'R1', missClass: null, retest: false })),
      res('k1', 'conclude'),
    ];
    const md = renderNote(session(worked, { kind: 'practice' }), { lookup }).markdown;
    assert.match(md, /> \[!example\] Thinking \(typed\)\n> integral of x is x\^2\/2/);
    assert.match(md, /> \[!example\] Answer \(typed\)\n> 1\/2\n>\n> \*\*Thinking:\*\* evaluate at 1/);
    assert.match(md, /> \[!success\] Solved with hints\n> Correct, after a hint\.\n>\n> Hint rung R1/);
    assert.match(md, /> \[!success\]- Model solution\n> HIDDEN-SOLUTION: \$\\tfrac12\$/);
    assert.ok(md.indexOf('Model solution') > md.indexOf('Solved with hints'));
    assert.match(md, /tags: \[lesson\]/);
    assert.match(md, /kind: practice/);
  });

  it('skips refused calls, dismissed conclusions, tool noise and thinking; names pictures and quotes tutor links', () => {
    const args = { statement: 'S', mode: 'recall', modelSolution: 'M', payload: { libraryId: 'x' } };
    const link = `[Tutor quote](lh-citation://v1/chat_1/msg_9?text=${encodeURIComponent('the key step')}&start=0&end=5&prefix=&suffix=)`;
    const rec = session(
      [
        { id: mid(), role: 'user', content: [{ type: 'text', text: `why ${link}?` }, { type: 'image', data: 'x', mimeType: 'image/png' }], timestamp: 1 },
        asst({ type: 'thinking', thinking: 'PRIVATE' }, call('p0', 'library_problem', args)),
        res('p0', 'library_problem', null, { isError: true }),
        asst(call('p1', 'library_problem', args)),
        res('p1', 'library_problem', { pluginProblem: { input: args } }),
        marker('problem-dismissed', { problemCallId: 'p1' }),
        asst(call('k1', 'conclude', { outcome: 'dismissed' })),
        res('k1', 'conclude'),
        asst(call('s1', 'send_to_user', { message: 'FAILED-OUTPUT' })),
        res('s1', 'send_to_user', null, { isError: true }),
      ],
      { kind: 'practice' },
    );
    const md = renderNote(rec).markdown;
    assert.doesNotMatch(md, /PRIVATE|FAILED-OUTPUT/);
    assert.equal((md.match(/\[!question\] Problem/g) ?? []).length, 1, 'the refused pose is not shown');
    assert.match(md, /> \[!warning\] Problem skipped/);
    assert.doesNotMatch(md, /Concluded|Gave up|Moved on/, 'the synthesized dismissal conclusion adds nothing');
    assert.match(md, /> \[!quote\] YOU\n\nwhy \n\n> Tutor quote: the key step\n\n\?\n\n\*\(a picture attached\)\*/);
  });

  it('has no content for a session nothing was said in', () => {
    assert.equal(renderNote(session([])).hasContent, false);
    assert.equal(renderNote(session([marker('graph-context', {}), asst(call('c', 'course_context', { course: 'ESC194' }))])).hasContent, false);
  });

  it('lists the library problems posed, only clean poses', () => {
    const a = { statement: 'S', mode: 'recall', modelSolution: 'M' };
    const rec = [
      asst(call('p0', 'library_problem', { ...a, payload: { libraryId: 'a' } })),
      res('p0', 'library_problem', null, { isError: true }),
      asst(call('p1', 'library_problem', { ...a, payload: { libraryId: 'b' } })),
      res('p1', 'library_problem'),
    ];
    assert.deepEqual(posedLibraryIds(rec), ['b']);
  });
});

describe('which course a session is in', () => {
  const known = ['ESC194', 'PHY180'];
  it('prefers its folder, then the course tools, then a library problem, then the title', () => {
    const tool = [asst(call('a', 'course_context', { course: 'phy180' }), call('b', 'library_search', { course: 'PHY180', query: 'x' }), call('c', 'study_map', { course: 'ESC194' }))];
    assert.deepEqual(detectCourse({ folderCourse: 'ESC194', messages: tool, title: 'PHY180 forces', known }), { code: 'ESC194', via: 'folder' });
    assert.deepEqual(detectCourse({ messages: tool, title: 'ESC194 limits', known }), { code: 'PHY180', via: 'tool' }, 'the course the tools asked about most');
    const lib = [asst(call('a', 'library_problem', { payload: { libraryId: 'esc194:Q1' } }))];
    assert.deepEqual(detectCourse({ messages: lib, title: 'x', known, libraryCourse: (id) => (id === 'esc194:Q1' ? 'ESC194' : '') }), { code: 'ESC194', via: 'tool' });
    assert.deepEqual(detectCourse({ messages: [], title: 'Practise esc194 with me', known }), { code: 'ESC194', via: 'title' });
    assert.deepEqual(detectCourse({ messages: [], title: 'Practise ABC123 with me', known }), { code: '', via: '' }, 'a code the vault does not know is not a course');
    assert.deepEqual(detectCourse({ messages: [], title: 'what to do now', known }), { code: '', via: '' });
  });

  it('reads the course of a sidebar folder, up its parents', () => {
    const org = {
      folders: [
        { id: 'folder_aleph_esc194', name: 'ESC194 Calculus I', parentId: null },
        { id: 'folder_x', name: 'PHY180 Classical Mechanics', parentId: null },
        { id: 'folder_y', name: 'Midterm prep', parentId: 'folder_x' },
        { id: 'folder_z', name: 'Misc', parentId: null },
      ],
      placements: { c1: { folderId: 'folder_aleph_esc194' }, c2: { folderId: 'folder_y' }, c3: { folderId: 'folder_z' }, c4: { folderId: null } },
    };
    assert.equal(folderCourseOf(org, 'c1'), 'ESC194');
    assert.equal(folderCourseOf(org, 'c2'), 'PHY180', 'by name, through the parent folder');
    assert.equal(folderCourseOf(org, 'c3'), '');
    assert.equal(folderCourseOf(org, 'c4'), '');
    assert.equal(folderCourseOf(org, 'unplaced'), '');
    assert.equal(folderCourseOf(null, 'c1'), '');
  });
});

describe('file names and ownership', () => {
  it('names notes like the old ones', () => {
    assert.equal(noteName({ code: 'ESC194', kind: 'teach', createdAt: '2026-11-25T12:00:00', title: 'Limit laws and continuity' }), 'ESC194 2026-11-25 Limit laws and continuity.md');
    assert.equal(noteName({ code: 'ESC194', kind: 'practice', createdAt: '2026-11-18T12:00:00', title: 'ESC194: Practise with me. Start with course_context, re-test any mist…' }), 'ESC194 Practice 2026-11-18 Practise with me. Start with course_context.md');
    assert.equal(noteName({ code: '', kind: 'teach', createdAt: '2026-11-28T12:00:00', title: 'What to do now?' }), '2026-11-28 What to do now.md');
    assert.equal(dateOf('2026-12-02T01:02:03'), '2026-12-02');
    assert.equal(shortTitle('a/b: c|d #tag [x]'), 'a b c d tag x');
    assert.ok(shortTitle('word '.repeat(30)).length <= 48);
    assert.equal(shortTitle('what does torque measure? (Course: PHY180. Start with course_context.)'), 'what does torque measure', 'the Courses page hint is not part of the name');
    assert.equal(shortTitle('ESC194 ESC194 Midterm Test #1 (2026) Q5: pose this library problem for…', 'ESC194'), 'Midterm Test 1 (2026) Q5 pose this library', 'the page repeats the code');
  });

  it('never takes another file with the same name: ours is reused, anyone else is skipped', () => {
    const dir = tmp();
    const mine = '---\nsource: learnharness\nchat: chat_1\n---\nold';
    fs.writeFileSync(path.join(dir, 'A.md'), '---\ntopic: someone elses\n---\n');
    assert.equal(claimFile(dir, 'A.md', 'chat_1'), path.join(dir, 'A (2).md'));
    fs.writeFileSync(path.join(dir, 'A (2).md'), mine);
    assert.equal(claimFile(dir, 'A.md', 'chat_1'), path.join(dir, 'A (2).md'), 'its own earlier file is found again');
    assert.equal(claimFile(dir, 'A.md', 'chat_2'), path.join(dir, 'A (3).md'), 'another chat\'s note is not taken');
    assert.equal(claimFile(dir, 'Free.md', 'chat_1'), path.join(dir, 'Free.md'));
  });
});

describe('writing notes into a vault', () => {
  function setup(opts = {}) {
    const root = tmp();
    const data = tmp();
    fs.mkdirSync(path.join(root, 'Courses', 'ESC194', 'Lessons'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Courses', 'ESC194 Calculus I.md'), '---\ncourse: ESC194\n---\n# ESC194\n');
    const sessions = new Map();
    const learningDir = tmp();
    fs.mkdirSync(path.join(learningDir, 'graph'));
    const learning = { directory: learningDir, getSession: (id) => sessions.get(id) ?? null, listSessions: () => [...sessions.keys()].map((id) => ({ id })) };
    const state = { enabled: true };
    const vault = createVault(() => root);
    const library = { available: () => false, getItem: () => null };
    const notes = createNotes({ root: () => root, dataDir: () => data, learning, vault, library, enabled: () => state.enabled, debounceMs: 5, ...opts });
    return { root, data, sessions, learning, state, notes };
  }
  const teach = [user('Teach me limits'), asst(text('Limits first.'), call('c1', 'course_context', { course: 'ESC194' }))];

  it("writes a session into its course's Lessons folder, atomically, and keeps the file as the session grows", () => {
    const { root, data, sessions, notes } = setup();
    sessions.set('chat_1', session(teach, { title: 'Limit laws' }));
    const r = notes.write('chat_1');
    assert.equal(r.file, path.join('Courses', 'ESC194', 'Lessons', 'ESC194 2026-12-02 Limit laws.md'));
    assert.equal(r.course, 'ESC194');
    const file = path.join(root, r.file);
    assert.match(fs.readFileSync(file, 'utf8'), /chat: chat_1/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('.')), [], 'no temp files left');
    assert.equal(notes.write('chat_1').changed, false, 'unchanged text is not rewritten');
    // the session goes on, and is retitled: same file, more text
    sessions.set('chat_1', session([...teach, user('And continuity?'), asst(text('Continuity next.'))], { title: 'Renamed later' }));
    const again = notes.write('chat_1');
    assert.equal(again.file, r.file);
    assert.equal(again.changed, true);
    assert.match(fs.readFileSync(file, 'utf8'), /topic: "Renamed later"[\s\S]*And continuity\?[\s\S]*Continuity next\./);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'notes-index.json'), 'utf8')).chat_1.file, r.file);
  });

  it('sends a session without a course to the root Lessons folder, and moves it when its course turns up', () => {
    const { root, sessions, notes } = setup();
    sessions.set('chat_1', session([user('What should I do now?'), asst(text('Start here.'))], { title: 'What to do now' }));
    const first = notes.write('chat_1');
    assert.equal(first.file, path.join('Lessons', '2026-12-02 What to do now.md'));
    assert.ok(fs.existsSync(path.join(root, first.file)));
    sessions.set('chat_1', session([user('What should I do now?'), asst(text('Start here.'), call('c', 'course_context', { course: 'ESC194' }))], { title: 'What to do now' }));
    const second = notes.write('chat_1');
    assert.equal(second.file, path.join('Courses', 'ESC194', 'Lessons', 'ESC194 2026-12-02 What to do now.md'));
    assert.equal(fs.existsSync(path.join(root, first.file)), false, 'the old copy of its own note is removed');
  });

  it('files a session by its sidebar folder', () => {
    const { root, sessions, learning, notes } = setup();
    fs.writeFileSync(path.join(learning.directory, 'graph', 'source-organization.json'), JSON.stringify({ version: 1, folders: [{ id: 'folder_aleph_esc194', name: 'ESC194 Calculus I', parentId: null }], placements: { chat_1: { folderId: 'folder_aleph_esc194' } } }));
    sessions.set('chat_1', session([user('hi'), asst(text('hello'))], { title: 'Hello' }));
    assert.equal(notes.write('chat_1').course, 'ESC194');
    assert.ok(fs.existsSync(path.join(root, 'Courses', 'ESC194', 'Lessons', 'ESC194 2026-12-02 Hello.md')));
  });

  it("does not overwrite someone else's note, skips imported sessions, empty sessions and the off switch", () => {
    const { root, sessions, state, notes } = setup();
    const dir = path.join(root, 'Courses', 'ESC194', 'Lessons');
    fs.writeFileSync(path.join(dir, 'ESC194 2026-12-02 Limit laws.md'), '---\ntopic: hand written\n---\nmine');
    sessions.set('chat_1', session(teach, { title: 'Limit laws' }));
    const r = notes.write('chat_1');
    assert.equal(path.basename(r.file), 'ESC194 2026-12-02 Limit laws (2).md');
    assert.equal(fs.readFileSync(path.join(dir, 'ESC194 2026-12-02 Limit laws.md'), 'utf8'), '---\ntopic: hand written\n---\nmine');
    sessions.set('chat_aleph_1', session(teach, { id: 'chat_aleph_1' }));
    assert.deepEqual(notes.write('chat_aleph_1'), { skipped: 'off' });
    sessions.set('chat_2', session([]));
    assert.deepEqual(notes.write('chat_2'), { skipped: 'nothing yet' });
    assert.deepEqual(notes.write('chat_missing'), { skipped: 'no session' });
    state.enabled = false;
    assert.deepEqual(notes.write('chat_1'), { skipped: 'off' });
  });

  it('writes nothing when the vault folder does not exist', () => {
    const { sessions, notes } = setup({ root: () => path.join(os.tmpdir(), 'aleph-notes-missing', String(Date.now())) });
    sessions.set('chat_1', session(teach));
    assert.deepEqual(notes.write('chat_1'), { skipped: 'no vault' });
  });

  it('writes after a quiet moment when a turn settles', async () => {
    const { root, sessions, notes } = setup();
    sessions.set('chat_1', session(teach, { title: 'Soon' }));
    notes.schedule('chat_1');
    notes.schedule('chat_1');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(fs.existsSync(path.join(root, 'Courses', 'ESC194', 'Lessons', 'ESC194 2026-12-02 Soon.md')));
    notes.close();
  });
});
