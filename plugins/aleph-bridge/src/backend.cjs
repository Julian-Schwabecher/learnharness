'use strict';
// Aleph bridge: the course side of the learner's old study app (Aleph) inside LearnHarness.
// - Tutor tools: course context (study map + what's due + mistakes due + recent practice), study maps, lesson notes,
//   the problem library (past tests, quizzes, problem sets, textbook exercises with their pictures), the mistake log
//   with 1/7/21-day re-tests, a practice log, and the Quercus (Canvas) hub's read-only tools.
// - A practice problem type, library_problem, that poses a library problem with its picture.
// - Handlers for the plugin's Courses page (main.js).
// - Lesson notes: each session is written into the vault as a note in Aleph's style (notes.cjs).
// - The next practice problem, prepared by background workers while the learner works (prepare.cjs, next_problem).
// Aleph's own data stays where it is and is only read: the vault (~/Obsidian/Learn, apart from the notes this plugin
// writes itself) and the library index. What the plugin changes (mistakes, practice log, config, rendered pictures,
// prepared problems) lives in its data directory.
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson, bounded } = require('./store.cjs');
const { createLibrary, withheld, KINDS } = require('./library.cjs');
const { createMistakes, describe: describeMistake } = require('./mistakes.cjs');
const { createPractice, describeRecord, RESULTS } = require('./practice.cjs');
const { createVault } = require('./vault.cjs');
const { createHub, deadlinesFor } = require('./hub.cjs');
const { createNotes } = require('./notes.cjs');
const { createSlots, createPreparer, workerDefinition, resultOf, pruneTasks } = require('./prepare.cjs');
const { createExamProvider, offerExamProvider } = require('./exam-provider.cjs');

const ALL = ['prober', 'teacher', 'practice'];
const TUTORS = ['teacher', 'practice'];
const DEFAULTS = {
  vault: path.join(os.homedir(), 'Obsidian', 'Learn'),
  library: path.join(os.homedir(), 'claude', 'learn', 'textbooks', 'library'),
  hubUrl: process.env.ALEPH_BRIDGE_HUB_URL || '',
  /** Who the learner is, told to the tutor (config.json "learner"). */
  learner: 'The learner is a university student.',
  /** Write each session as a note into the vault. */
  notes: true,
  /** Prepare the next practice problem in the background (uses the model: cheap slot by default). */
  prepareNext: true,
  /** Which model prepares it: 'cheap' = the configured cheap slot, 'session' = the practice session's own model. */
  prepareModel: 'cheap',
};

const textResult = (text, details = null) => ({ content: [{ type: 'text', text }], details });
const str = (v, max = 400) => String(v ?? '').trim().slice(0, max);
const COURSE = { type: 'string', description: 'Course code, e.g. ESC194', minLength: 6, maxLength: 12 };

function excerpt(it, n = 220) {
  const t = String(it.text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function itemLine(it) {
  const answer = withheld(it) ? 'graded work, answer withheld' : it.answerKind ? `answer: ${it.answerKind}` : 'no answer key';
  const picture = it.question.length ? 'picture' : 'text only';
  return `- ${it.id} · ${it.kind} · ${it.source} ${it.label}${it.topics.length ? ` · ${it.topics.join(', ')}` : ''} · ${answer} · ${picture}${it.listed ? ` · listed: ${it.listed}` : ''}\n  ${excerpt(it)}`;
}

exports.activate = function activate(ctx) {
  const configFile = path.join(ctx.dataDirectory, 'config.json');
  const config = () => ({ ...DEFAULTS, ...readJson(configFile, {}) });
  const log = (msg) => console.warn(`[aleph-bridge] ${msg}`);

  const library = createLibrary({ dir: () => config().library, cacheDir: () => path.join(ctx.dataDirectory, 'cache') });
  const mistakes = createMistakes(() => ctx.dataDirectory);
  const practice = createPractice(() => ctx.dataDirectory);
  const vault = createVault(() => config().vault);
  const hub = createHub({ url: () => config().hubUrl, log });
  void hub.refresh(true);
  const notes = createNotes({ root: () => config().vault, dataDir: () => ctx.dataDirectory, learning: ctx.learning, vault, library, enabled: () => config().notes !== false, log });
  const slots = createSlots(() => ctx.dataDirectory);
  const preparer = createPreparer({
    slots,
    library,
    learning: ctx.learning,
    workers: ctx.workers,
    log,
    enabled: () => config().prepareNext !== false,
    /** The explicit model for background preparation; no model configured means no preparation, never a silent other model. */
    model: async (record) => {
      const pick = config().prepareModel === 'session' ? { model: record.settings?.model, thinkingLevel: record.settings?.thinkingLevel } : (await ctx.inference.catalog()).slots?.cheap;
      return pick?.model ? { provider: pick.model.provider, id: pick.model.id, ...(pick.thinkingLevel ? { thinkingLevel: pick.thinkingLevel } : {}) } : null;
    },
  });
  const offWorker = ctx.workers.register(workerDefinition(library));
  pruneTasks(ctx.dataDirectory);
  const offEvents = ctx.events.on((event) => {
    if (event.type === 'turn-settled' || event.type === 'record-changed') notes.schedule(event.chatId);
    if (event.type === 'turn-settled') void preparer.onSettled(event.chatId);
    if (event.type === 'chats-changed' && slots.list().length) {
      const live = new Set(ctx.learning.listSessions().map((s) => s.id));
      slots.gc((id) => live.has(id));
      pruneTasks(ctx.dataDirectory);
    }
  });

  const courseName = (code) => vault.course(code)?.name ?? '';
  const knownCourse = (code) => {
    const c = str(code, 12).toUpperCase();
    if (!/^[A-Z]{3}\d{3}[A-Z0-9]*$/.test(c)) throw new Error(`"${code}" is not a course code; their courses: ${vault.courses().map((x) => x.code).join(', ')}`);
    return c;
  };

  async function deadlinesText(course, signal) {
    try {
      const r = await hub.call('upcoming_deadlines', { days: 21, ...(course ? { course } : {}) }, { timeoutMs: 20_000, signal });
      return deadlinesFor(r.text, course) || 'Nothing due in the next 21 days.';
    } catch (err) {
      return `The Quercus hub did not answer (${String(err?.message ?? err).slice(0, 200)}).`;
    }
  }

  async function courseContext(code, signal) {
    const c = knownCourse(code);
    const map = vault.studyMap(c);
    const parts = [`# ${c} ${courseName(c)}`.trim()];
    if (map) {
      parts.push(`Study map updated ${map.meta.updated ?? '?'} (lectures processed: ${map.meta.lectures_processed ?? '?'}). Read more with study_map.`);
      for (const want of ['where the course is', 'coming up']) {
        const s = map.sections.find((x) => x.title.toLowerCase().includes(want));
        if (s) parts.push(`## ${s.title}\n${s.text}`);
      }
    } else parts.push('No study map for this course.');
    parts.push(`## Due (Quercus)\n${await deadlinesText(c, signal)}`);
    const m = mistakes.due(c, Date.now(), 5);
    parts.push(`## Mistakes due for re-test: ${m.dueCount} due, ${m.open} open\n${m.due.map(describeMistake).join('\n') || 'None due.'}`);
    const h = practice.history(c, '', 6);
    parts.push(`## Recent practice (${h.total} records)\n${h.recent.map(describeRecord).join('\n') || 'None yet.'}`);
    return bounded(parts.join('\n\n'), 16_000);
  }

  // The exam-prep plugin (if installed) can use the library, exam dates, practice and mistakes through this provider.
  const offExamProvider = offerExamProvider(
    createExamProvider({
      library,
      vault,
      hub,
      mistakes,
      practice,
      // all courses at once: the hub refuses a course code that matches several sections (ESC103), and examDatesFrom picks the course out
      deadlines: async () => (await hub.call('upcoming_deadlines', { days: 120 }, { timeoutMs: 20_000 })).text,
    }),
  );

  // ── tools for the tutor ───────────────────────────────────────────────────────────────────────────────────
  const offTools = [];
  offTools.push(
    ctx.registerTools({
      agents: ALL,
      create: (context) => [
        {
          name: 'course_context',
          label: 'Course context',
          description:
            "the learner's situation in one of their university courses: where the course is and what's coming up (from their study map), what is due on Quercus in the next 3 weeks, mistakes due for re-test, and recent practice. Call it at the start of a session about a course.",
          parameters: { type: 'object', properties: { course: COURSE }, required: ['course'], additionalProperties: false },
          execute: async (_id, input, signal) => textResult(await courseContext(input.course, signal), { course: input.course }),
        },
        {
          name: 'study_map',
          label: 'Study map',
          description:
            "Read the learner's study map for a course: built from their lecture transcripts, syllabus and Quercus. Without section: the list of sections. With section (words from a section title, e.g. 'key definitions', 'what you need to learn', 'lecture log'): that section.",
          parameters: { type: 'object', properties: { course: COURSE, section: { type: 'string', maxLength: 80 } }, required: ['course'], additionalProperties: false },
          execute: async (_id, input) => {
            const c = knownCourse(input.course);
            const map = vault.studyMap(c);
            if (!map) return textResult(`No study map for ${c}.`);
            if (!input.section) return textResult(`${c} ${map.name} study map (updated ${map.meta.updated ?? '?'}), sections:\n${map.sections.map((s) => `- ${s.title || '(intro)'} (${s.text.length} chars)`).join('\n')}`);
            const s = vault.mapSection(c, input.section);
            return textResult(s ? bounded(`## ${s.title}\n${s.text}`, 20_000) : `No section matching "${input.section}". Sections: ${map.sections.map((x) => x.title).filter(Boolean).join('; ')}`);
          },
        },
        {
          name: 'course_notes',
          label: 'Lesson notes',
          description:
            "the learner's notes from past lessons and discussions in a course (written by their previous tutor). Without note: list them, newest first (optionally only those containing query words). With note (its name from the list): read it.",
          parameters: { type: 'object', properties: { course: COURSE, query: { type: 'string', maxLength: 120 }, note: { type: 'string', maxLength: 200 } }, required: ['course'], additionalProperties: false },
          execute: async (_id, input) => {
            const c = knownCourse(input.course);
            if (input.note) {
              const n = vault.note(c, input.note);
              return textResult(n ? bounded(n.text, 24_000) : `No note "${input.note}" in ${c}.`);
            }
            const list = vault.notes(c, input.query);
            return textResult(list.length ? `${list.length} notes:\n${list.slice(0, 40).map((n) => `- ${n.name} (${n.folder === 'Lessons' ? 'lesson' : 'discussion'}${n.topic ? `, ${n.topic}` : ''}, ${Math.round(n.size / 1000)}k chars)`).join('\n')}` : `No notes in ${c}${input.query ? ` matching "${input.query}"` : ''}.`);
          },
        },
        {
          name: 'practice_history',
          label: 'Practice history',
          description: "the learner's practice record in a course: per-topic tallies (right/partly/wrong) and their most recent attempts. Optionally narrowed to a topic.",
          parameters: { type: 'object', properties: { course: COURSE, topic: { type: 'string', maxLength: 120 }, limit: { type: 'integer', minimum: 1, maximum: 40 } }, required: ['course'], additionalProperties: false },
          execute: async (_id, input) => {
            const c = knownCourse(input.course);
            const h = practice.history(c, input.topic, input.limit ?? 10);
            const topics = h.topics.slice(0, 25).map((t) => `- ${t.topic}: ${t.right} right, ${t.partly} partly, ${t.wrong} wrong${t.other ? `, ${t.other} other` : ''} (last ${t.last.slice(0, 10)})`);
            return textResult(bounded(`${h.total} records.\n\nBy topic:\n${topics.join('\n') || 'none'}\n\nRecent:\n${h.recent.map(describeRecord).join('\n') || 'none'}`, 16_000));
          },
        },
        ...hubTools(),
      ],
    }),
  );

  /** The Quercus hub's read-only tools, as listed at the last refresh. */
  function hubTools() {
    void hub.refresh();
    return hub.listed().map((t) => ({
      name: `quercus_${t.name}`.slice(0, 64),
      label: `Quercus: ${t.name.replace(/_/g, ' ')}`,
      description: `Quercus (the Canvas course site) through the learner's course hub. ${t.description}`.slice(0, 1500),
      parameters: t.parameters,
      execute: async (_id, input, signal) => {
        const r = await hub.call(t.name, input ?? {}, { signal, timeoutMs: 45_000 });
        return { content: [{ type: 'text', text: bounded(r.text || '(empty)', 40_000) }, ...r.images.slice(0, 4).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }))], details: { tool: t.name } };
      },
    }));
  }

  offTools.push(
    ctx.registerTools({
      agents: TUTORS,
      create: (context) => [
        {
          name: 'library_search',
          label: 'Problem library',
          description:
            "Search the learner's problem library for a course: real problems from their course's past tests, quizzes, tutorials, problem sets, lecture examples and textbook exercises, with pictures and (often) answer keys. Without query or topic: what the course's library holds (kinds, topics, documents). Graded work without a posted solution is left out unless includeAssigned is true (then never give its answer).",
          parameters: {
            type: 'object',
            properties: {
              course: COURSE,
              query: { type: 'string', maxLength: 200, description: 'Words to search for' },
              topic: { type: 'string', maxLength: 120, description: 'A topic name exactly as the overview lists it' },
              kind: { type: 'string', enum: KINDS },
              withAnswer: { type: 'boolean', description: 'Only problems with a solution or book answer' },
              limit: { type: 'integer', minimum: 1, maximum: 15 },
              offset: { type: 'integer', minimum: 0, maximum: 5000 },
              includeAssigned: { type: 'boolean' },
            },
            required: ['course'],
            additionalProperties: false,
          },
          execute: async (_id, input) => {
            const c = knownCourse(input.course);
            if (!library.available()) return textResult('The problem library is not available on this computer.');
            if (!input.query && !input.topic && !input.kind) {
              const o = library.overview(c);
              return textResult(
                bounded(
                  `${c} library: ${o.total} problems.\nKinds: ${o.kinds.map((k) => `${k.kind} ${k.count}`).join(', ')}\n\nTopics (course order):\n${o.topics.map((t) => `- ${t.topic} (${t.count})${t.about ? `: ${t.about}` : ''}`).join('\n')}\n\nDocuments:\n${o.docs.map((d) => `- ${d.source} (${d.kind}, ${d.count})`).join('\n')}`,
                  16_000,
                ),
              );
            }
            const r = library.search({ ...input, course: c, limit: input.limit ?? 8 });
            return textResult(r.items.length ? `${r.total} found${r.total > r.items.length ? ` (showing ${r.items.length}; use offset for more)` : ''}:\n${r.items.map(itemLine).join('\n')}` : 'Nothing found.', { course: c, ids: r.items.map((i) => i.id) });
          },
        },
        {
          name: 'library_get',
          label: 'Library problem',
          description:
            "One library problem in full: its words (Markdown/LaTeX; garbled for textbook exercises, so trust the picture), instruction, source, and its picture. With solution: true, also the solution's picture (never for graded work without a posted solution). The picture is shown to the learner only when you pose it with library_problem (practice) — otherwise restate the problem in your own words.",
          parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 200 }, solution: { type: 'boolean' } }, required: ['id'], additionalProperties: false },
          execute: async (_id, input) => {
            const it = library.getItem(input.id);
            if (!it) return textResult(`No library problem "${input.id}".`);
            const lines = [
              `${it.id} · ${it.course} · ${it.kind} · ${it.source} ${it.label}${it.year ? ` (${it.year})` : ''}`,
              it.topics.length ? `Topics: ${it.topics.join(', ')}` : '',
              it.instruction ? `Instruction: ${it.instruction}` : '',
              withheld(it) ? 'GRADED WORK (assigned, no posted solution): teach the ideas it needs with other examples; never solve it or give its answer.' : `Answer key: ${it.answerKind || 'none'}`,
              it.flags.length ? `Build flags: ${it.flags.join(', ')}` : '',
              '',
              it.text || '(no text layer: read the picture)',
            ].filter((l) => l !== '');
            const content = [{ type: 'text', text: bounded(lines.join('\n'), 20_000) }];
            try {
              const q = await library.picture(it, 'question');
              if (q) content.push({ type: 'image', data: q, mimeType: 'image/png' });
              if (input.solution && !withheld(it)) {
                const s = await library.picture(it, 'solution');
                content.push(s ? { type: 'image', data: s, mimeType: 'image/png' } : { type: 'text', text: 'This problem has no solution picture.' });
              }
            } catch (err) {
              content.push({ type: 'text', text: `(picture unavailable: ${String(err?.message ?? err).slice(0, 160)})` });
            }
            return { content, details: { id: it.id, source: `${it.source} ${it.label}`, solution: !!input.solution && !withheld(it) } };
          },
        },
        {
          name: 'mistakes',
          label: 'Mistake log',
          description:
            "the learner's mistake log. Each mistake comes back as a fresh variant after 1, 7 and 21 days and retires after right answers in 3 separate sessions. action due: what is due now in a course (re-test these early in practice with a NEW variant, not the same problem). action add: after a real error (course, topic, problem in one line, error = what went wrong, in one line; confidence if they said how sure they were). action result: after a re-test (id, correct). action list: all entries of a course. action sweep: before a test, bring retired entries on its topics back once (course, ids, test).",
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['due', 'add', 'result', 'list', 'sweep'] },
              course: COURSE,
              topic: { type: 'string', maxLength: 120 },
              problem: { type: 'string', maxLength: 600 },
              error: { type: 'string', maxLength: 600 },
              source: { type: 'string', maxLength: 200 },
              confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
              id: { type: 'string', maxLength: 12 },
              correct: { type: 'boolean' },
              ids: { type: 'array', items: { type: 'string', maxLength: 12 }, maxItems: 40 },
              test: { type: 'string', maxLength: 120 },
            },
            required: ['action'],
            additionalProperties: false,
          },
          execute: async (_id, input) => {
            const session = context?.chatId ?? '';
            if (input.action === 'due') {
              const r = mistakes.due(input.course, Date.now(), 5);
              return textResult(`${r.dueCount} due, ${r.open} open${input.course ? ` in ${input.course}` : ''}.\n${r.due.map(describeMistake).join('\n')}`);
            }
            if (input.action === 'add') {
              const { entry, updated } = mistakes.add({ course: input.course ?? '', topic: input.topic, problem: input.problem, error: input.error, source: input.source, confidence: input.confidence });
              return textResult(`${updated ? 'Updated' : 'Added'} ${entry.id}; first re-test due ${entry.due.slice(0, 10)}.`);
            }
            if (input.action === 'result') {
              if (!input.id || typeof input.correct !== 'boolean') throw new Error('result needs id and correct');
              const m = mistakes.result(input.id, input.correct, session);
              return textResult(m ? (m.retired ? `${m.id} retired: right in ${m.sessions.length} separate sessions.` : `${m.id}: next re-test ${m.due.slice(0, 10)}.`) : `No mistake ${input.id}.`);
            }
            if (input.action === 'sweep') {
              if (!input.course || !input.ids?.length || !input.test) throw new Error('sweep needs course, ids and test');
              const r = mistakes.sweep(input.course, input.ids, input.test);
              return textResult(`Brought back ${r.swept.length}: ${r.swept.map((m) => m.id).join(', ') || 'none'}${r.skipped.length ? `; skipped ${r.skipped.join(', ')}` : ''}.`);
            }
            const all = mistakes.list(input.course);
            return textResult(bounded(all.map(describeMistake).join('\n') || 'No mistakes logged.', 20_000));
          },
        },
        {
          name: 'practice_log',
          label: 'Log practice',
          description:
            "Add one attempt to the learner's practice record (what course_context and practice_history read) after a problem is finished: course, topic, the problem in one line, result, and libraryId when it came from the library; mistakeId when it was a re-test.",
          parameters: {
            type: 'object',
            properties: {
              course: COURSE,
              topic: { type: 'string', minLength: 1, maxLength: 120 },
              problem: { type: 'string', minLength: 1, maxLength: 600 },
              result: { type: 'string', enum: RESULTS },
              hints: { type: 'integer', minimum: 0, maximum: 20 },
              miss: { type: 'string', maxLength: 300, description: 'What went wrong, in one line' },
              libraryId: { type: 'string', maxLength: 200 },
              mistakeId: { type: 'string', maxLength: 12 },
            },
            required: ['course', 'topic', 'problem', 'result'],
            additionalProperties: false,
          },
          execute: async (_id, input) => {
            const rec = practice.log({ session: context?.chatId ?? '', mode: 'learnharness', ...input, course: knownCourse(input.course) });
            return textResult(`Logged (${rec.at}).`);
          },
        },
      ],
    }),
  );

  offTools.push(
    ctx.registerTools({
      agents: ['practice'],
      create: (context) => [
        {
          name: 'next_problem',
          label: 'Next problem',
          description:
            "The next library problem, already prepared while the learner worked on the one just concluded: pass the result of that problem (right, partly or wrong, your own read of the verdict). Returns the library id, a cleaned-up statement and a worked solution to pose with library_problem, or says nothing is ready (then choose as usual).",
          // plain string, not an enum: the Claude Code route ends the turn on an argument that breaks the schema
          parameters: { type: 'object', properties: { result: { type: 'string', description: 'right, partly or wrong' } }, required: ['result'] },
          execute: async (_id, input, signal) => {
            const result = resultOf(input?.result);
            const view = await preparer.find(context.chatId, result, signal);
            if (view.status !== 'ready') return textResult(`Nothing is ready: ${view.reason}. Choose the next problem as usual (library_search).`, { status: view.status });
            const c = view.cand;
            return textResult(
              [
                `Prepared for a "${result}" result: ${c.source} (${c.kind}${c.topics?.length ? `; ${c.topics.join(', ')}` : ''}).`,
                `library_problem payload.libraryId: ${c.libraryId}`,
                `Worked solution checked against: ${c.checkedAgainst || 'unknown'}${c.note ? `. Note: ${c.note}` : ''}.`,
                'It was prepared by a background model: read it, fix anything wrong, and make it yours before you pose it (the modelSolution you commit is yours). Pose it with library_problem unless the learner asked for something else.',
                '',
                '## statement',
                c.statement,
                '',
                '## modelSolution',
                c.modelSolution,
              ].join('\n'),
              { status: 'ready', libraryId: c.libraryId, source: c.source, checkedAgainst: c.checkedAgainst },
            );
          },
        },
      ],
    }),
  );

  // ── library problems as a practice problem type ───────────────────────────────────────────────────────────
  const offProblem = ctx.registerProblemType({
    id: 'library',
    label: 'Library problem',
    contractVersion: 1,
    tool: {
      toolName: 'library_problem',
      description:
        "Pose a problem from the learner's library (library_search / library_get) with its original picture shown to them. payload.libraryId = the library id. statement = the problem's words as the library gives them (clean up garbled textbook text using the picture; do not describe the picture). modelSolution = a complete worked solution (check it against the library's solution picture when there is one).",
    },
    problemSchema: { type: 'object', properties: { libraryId: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['libraryId'], additionalProperties: false },
    submissionSchema: { type: 'string', minLength: 1, maxLength: 20_000 },
    validateProblem: (context) => {
      const id = context?.input?.payload?.libraryId;
      const it = library.getItem(id);
      if (!it) return [`No library problem "${id}". Use an id from library_search.`];
      if (withheld(it)) return [`${id} is graded work without a posted solution: choose another problem.`];
      return undefined;
    },
    validateSubmission: (context) => (String(context?.submission ?? '').trim() ? undefined : ['Write your answer.']),
    processSubmission: (context) => {
      const it = library.getItem(context.input.payload.libraryId);
      return it ? { libraryId: it.id, source: `${it.source} ${it.label}`, answerKey: it.answerKind || 'none' } : { libraryId: context.input.payload.libraryId, missing: true };
    },
  });

  // ── what the tutor is told ────────────────────────────────────────────────────────────────────────────────
  const courseList = vault.courses().map((c) => `${c.code} ${c.name}`).join('; ');
  const common = [
    `Course tools (Aleph bridge). ${config().learner} Courses: ${courseList || 'see course_context'}.`,
    '- When a session is about one of their courses, call course_context for it first: where the course is, what is coming up and due, mistakes due for re-test, recent practice.',
    '- His study maps (study_map) and lesson notes (course_notes) say what their lectures covered and how their course frames a topic; follow their notation and scope.',
    '- quercus_* tools read their Quercus (Canvas) course site: deadlines, announcements, assignments, course documents, grades, schedule.',
    '- Graded work: never solve or give the answer to current assigned work (Quercus assignments that are not past due, or library problems marked graded work). Teach the ideas it needs with different examples.',
  ];
  const offInstructions = [
    ctx.registerInstructions({ agents: ['prober'], text: common.join('\n') }),
    ctx.registerInstructions({
      agents: ['teacher'],
      text: [
        ...common,
        '- For worked examples and checks, prefer real problems from their library (library_search, library_get) over invented ones; restate them in your own words.',
        '- When they make a real error, add it to their mistake log (mistakes action add).',
      ].join('\n'),
    }),
    ctx.registerInstructions({
      agents: ['practice'],
      text: [
        ...common,
        '- Problems: prefer real problems from their library (library_search) to invented ones, and pose them with library_problem so they see the original picture. Read the problem with library_get first.',
        '- Mistakes: early in a practice session check mistakes action due for the course and re-test due entries with a fresh variant; record mistakes action result afterwards. When they make a real error, mistakes action add.',
        '- After you conclude a problem, record it with practice_log.',
        '- The next problem: it is prepared while they work. After you conclude a problem the turn ends, as above; when they move on (their Next problem go-ahead, or their words asking for it), call next_problem first, with the result of the problem you just concluded (right, partly or wrong). If it returns a problem, pose it with library_problem (its library id; use its statement and worked solution after checking them, fixing anything wrong) unless they asked for something else, and do not search the library for another. If it says nothing is ready, choose the next problem as usual.',
      ].join('\n'),
    }),
  ];

  // ── the Courses page ──────────────────────────────────────────────────────────────────────────────────────
  ctx.handle('overview', () => ({
    courses: vault.courses().map((c) => {
      const m = mistakes.due(c.code, Date.now(), 0);
      return { code: c.code, name: c.name, mistakesDue: m.dueCount, mistakesOpen: m.open, practice: practice.history(c.code, '', 1).total };
    }),
    library: library.available(),
    hub: hub.status(),
    config: config(),
  }));
  ctx.handle('course', (input) => {
    const c = knownCourse(input?.code);
    const map = vault.studyMap(c);
    const pick = (want) => map?.sections.find((s) => s.title.toLowerCase().includes(want)) ?? null;
    const m = mistakes.due(c, Date.now(), 20);
    return {
      code: c,
      name: courseName(c),
      updated: map?.meta.updated ?? '',
      where: pick('where the course is'),
      comingUp: pick('coming up'),
      mistakes: { due: m.due, dueCount: m.dueCount, open: m.open },
      practice: practice.history(c, '', 8),
      library: library.available() ? library.overview(c) : null,
      notes: vault.notes(c).slice(0, 30).map((n) => ({ name: n.name, folder: n.folder, topic: n.topic, date: n.date })),
    };
  });
  ctx.handle('deadlines', async (input) => ({ text: await deadlinesText(input?.code ? knownCourse(input.code) : '', ctx.signal) }));
  ctx.handle('library-search', (input) => {
    const c = knownCourse(input?.course);
    const r = library.search({ course: c, query: str(input?.query, 200), topic: str(input?.topic, 120) || undefined, kind: KINDS.includes(input?.kind) ? input.kind : undefined, limit: 30, offset: Math.max(0, Number(input?.offset) || 0), includeAssigned: true });
    return {
      total: r.total,
      items: r.items.map((it) => ({ id: it.id, kind: it.kind, source: it.source, label: it.label, year: it.year, topics: it.topics, answerKind: it.answerKind, withheld: withheld(it), excerpt: excerpt(it, 200), picture: it.question.length > 0 })),
    };
  });
  ctx.handle('library-item', (input) => {
    const it = library.getItem(str(input?.id, 200));
    if (!it) throw new Error('No such problem.');
    const { question, solution, ...rest } = it;
    return { ...rest, withheld: withheld(it), hasPicture: question.length > 0, hasSolutionPicture: solution.length > 0 && !withheld(it) };
  });
  ctx.handle('figure', async (input) => {
    const it = library.getItem(str(input?.id, 200));
    if (!it) throw new Error('No such problem.');
    const side = input?.side === 'solution' ? 'solution' : 'question';
    if (side === 'solution' && withheld(it)) throw new Error('Graded work: no solution shown.');
    const data = await library.picture(it, side);
    return data ? { dataUrl: `data:image/png;base64,${data}` } : { none: true };
  });
  ctx.handle('note', (input) => {
    const n = vault.note(knownCourse(input?.code), str(input?.name, 200));
    if (!n) throw new Error('No such note.');
    return { name: n.name, text: bounded(n.text, 200_000) };
  });
  ctx.handle('write-notes', (input) => {
    const ids = typeof input?.chatId === 'string' ? [input.chatId] : ctx.learning.listSessions().map((s) => s.id);
    return ids.map((id) => ({ chat: id, ...notes.write(id) })).filter((r) => !r.skipped || typeof input?.chatId === 'string');
  });
  ctx.handle('get-config', () => config());
  ctx.handle('save-config', (input) => {
    const next = { ...readJson(configFile, {}) };
    for (const key of ['notes', 'prepareNext']) if (typeof input?.[key] === 'boolean') next[key] = input[key];
    if (input?.prepareModel === 'cheap' || input?.prepareModel === 'session') next.prepareModel = input.prepareModel;
    for (const key of ['vault', 'library', 'hubUrl']) {
      if (typeof input?.[key] !== 'string') continue;
      const v = input[key].trim();
      if (key === 'hubUrl' && v && !/^https?:\/\//.test(v)) throw new Error('The hub address must start with http:// or https://');
      next[key] = v;
    }
    writeJson(configFile, next);
    void hub.refresh(true);
    return config();
  });

  return () => {
    for (const off of [...offTools, ...offInstructions, offProblem, offEvents, offWorker, offExamProvider]) off();
    notes.close();
    library.close();
  };
};
