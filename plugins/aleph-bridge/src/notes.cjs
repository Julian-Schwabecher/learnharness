'use strict';
// Lesson notes: a LearnHarness session written into the learner's Obsidian vault in the style the old study app used
// (md-log): front matter, "> [!quote] YOU" / "> [!abstract] CLAUDE" callouts, problems and quizzes as callouts, the
// outcome of each problem. The note is re-rendered from the saved session after each settled turn and written
// atomically; a file is only ever overwritten when its front matter says it is this session's note.
//
// Everything that decides what is written is pure (renderNote, detectCourse, noteName, ownership) so it is tested on
// synthetic sessions. Only learner-visible content is rendered: the problem's model solution and a quiz's answer key
// and explanation appear only once the problem is concluded or the question answered.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./store.cjs');
const { frontMatter } = require('./vault.cjs');

const CODE = '[A-Z]{3}\\d{3}[A-Z0-9]*';
const CODE_RE = new RegExp(`^${CODE}$`);
const CODE_IN_TEXT = new RegExp(`\\b(${CODE})\\b`);
const IMPORTED = 'chat_aleph_';
const QUESTION_TOOLS = new Set(['quiz', 'probe', 'ask_user_question', 'explain', 'recall']);
const COURSE_TOOLS = new Set(['course_context', 'study_map', 'course_notes', 'practice_history', 'library_search', 'mistakes', 'practice_log']);
const OUTCOMES = {
  solved: ['success', 'Solved'],
  solvedWithHints: ['success', 'Solved with hints'],
  movedOn: ['warning', 'Moved on'],
  surrendered: ['failure', 'Gave up'],
};

const isImported = (chatId) => String(chatId).startsWith(IMPORTED);

// ── text helpers ─────────────────────────────────────────────────────────────────────────────────────────────

const clean = (s) => String(s ?? '').replace(/\r\n?/g, '\n').trim();

/** Every line of `text` as a callout body line. */
function quote(text) {
  return clean(text)
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

/** A callout: "> [!kind] Title" then the body parts (blank-line separated); a kind ending in "-" is a folded one. */
function callout(kind, title, ...body) {
  const fold = kind.endsWith('-');
  const lines = [`> [!${fold ? kind.slice(0, -1) : kind}]${fold ? '-' : ''} ${title}`];
  const text = body.filter((b) => b !== null && b !== undefined && String(b).trim() !== '').map(quote);
  return [...lines, ...text.flatMap((t, i) => (i === 0 ? [t] : ['>', t]))].join('\n');
}

/** The line the Courses page adds to a question it starts a session with: an instruction to the tutor, not the learner's words. */
const withoutPageHint = (text) => String(text).replace(/\n*\(Course: [A-Z0-9]+\. Start with course_context\.\)\s*$/, '');

/** A tutor quote link in a learner message, as readable text (the host's own export does the same). */
function readableCitations(text) {
  return String(text).replace(/\[Tutor quote\]\((lh-citation:\/\/v1\/[^\s)]+)\)/g, (_m, href) => {
    try {
      const quoted = new URL(href).searchParams.get('text') ?? '';
      return quoted ? `\n\n${quote(`Tutor quote: ${quoted}`)}\n\n` : '';
    } catch {
      return '';
    }
  });
}

function contentText(content) {
  if (typeof content === 'string') return { text: content, pictures: 0 };
  let pictures = 0;
  const text = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (b?.type === 'text' && typeof b.text === 'string') text.push(b.text);
    else if (b?.type === 'image') pictures++;
  }
  return { text: text.join('\n\n'), pictures };
}

const blockId = (callId) => `^q-${String(callId).replace(/[^A-Za-z0-9]/g, '').slice(-10).toLowerCase() || 'x'}`;

// ── what a session said ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Every tool call by id, its result, and the send_to_user calls that failed (retry context, not something the learner
 * saw). A call counts as having happened only through its clean result.
 */
function callTable(messages) {
  const calls = new Map();
  const results = new Map();
  const failed = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === 'toolCall') calls.set(b.id, { id: b.id, name: b.name, args: b.arguments ?? {}, messageId: m.id });
      if (m.stopReason === 'error' || m.stopReason === 'aborted') for (const b of m.content) if (b?.type === 'toolCall' && b.name === 'send_to_user') failed.add(b.id);
    } else if (m.role === 'toolResult') {
      results.set(m.toolCallId, m);
      if (m.isError && m.toolName === 'send_to_user') failed.add(m.toolCallId);
    }
  }
  return { calls, results, failed };
}

const isProblemTool = (name, result) => name === 'problem' || name === 'library_problem' || !!result?.details?.pluginProblem;
const clientVisible = (result) => !!result && !result.isError;

/**
 * The libraryId and statement of a posed practice problem: a library_problem's payload, or the pose snapshot a plugin
 * problem type saved on its acknowledgment.
 */
function posedProblem(call, result) {
  const snap = result?.details?.pluginProblem;
  const input = snap?.input ?? call.args;
  return {
    statement: clean(input?.statement ?? call.args?.statement),
    modelSolution: clean(input?.modelSolution ?? call.args?.modelSolution),
    libraryId: String(input?.payload?.libraryId ?? call.args?.payload?.libraryId ?? ''),
  };
}

/** The library problems a session posed, in order (also what next-problem preparation must not repeat). */
function posedLibraryIds(messages) {
  const { calls, results } = callTable(messages);
  const ids = [];
  for (const [id, call] of calls) {
    if (call.name !== 'library_problem' || !clientVisible(results.get(id))) continue;
    const lib = String(call.args?.payload?.libraryId ?? '');
    if (lib) ids.push(lib);
  }
  return ids;
}

function confidenceLine(d) {
  if (typeof d.confidence === 'number') return `How sure: ${Math.round(d.confidence)}%`;
  return '';
}

function questionCards(call, result, ctx) {
  const d = result?.details && typeof result.details === 'object' ? result.details : null;
  const answered = clientVisible(result) && d && typeof d.questionText === 'string';
  const q = clean(answered ? d.questionText : (call.args?.question ?? call.args?.prompt ?? ''));
  if (!q && !answered) return [];
  const title = call.name === 'explain' || call.name === 'recall' ? 'Recall check' : call.name === 'ask_user_question' ? 'Question' : 'Quiz';
  const extra = clean(call.args?.details);
  const opts = answered && Array.isArray(d.options) && d.options.length ? d.options.map((o) => `${o.index}. ${o.label}`) : (Array.isArray(call.args?.options) ? call.args.options : []).map((o) => `- ${o?.label ?? o}`);
  const cards = [`${callout('question', title, q, extra, opts.join('\n'))}\n\n${blockId(ctx.id)}`];
  if (!answered) return cards;
  const picked = (Array.isArray(d.answers) ? d.answers : []).map((a) => `${a.index}. ${a.label}`);
  if (d.dismissed) return [...cards, callout('warning', `${title} — cancelled`, '(skipped)')];
  if (d.dontKnow) return [...cards, callout('question', "Answer — I don't know", "Your answer: I don't know")];
  const mine = [...picked, clean(d.other), clean(d.text)].filter(Boolean).join('; ');
  const thinking = [clean(d.thinking ?? d.note) ? `**Thinking:** ${clean(d.thinking ?? d.note)}` : '', clean(d.readingThinking) ? `**Thinking while reading:** ${clean(d.readingThinking)}` : ''].filter(Boolean).join('\n\n');
  if (typeof d.correct === 'boolean') {
    const right = (Array.isArray(d.correctIndices) ? d.correctIndices : [])
      .map((i) => (Array.isArray(d.options) ? d.options.find((o) => o.index === i) : null))
      .filter(Boolean)
      .map((o) => `${o.index}. ${o.label}`)
      .join('; ');
    return [
      ...cards,
      callout(d.correct ? 'success' : 'failure', `${title} — ${d.correct ? 'correct ✓' : 'incorrect ✗'}`, `Your answer: ${mine || '(none)'}${right ? `\nCorrect answer: ${right}` : ''}`, clean(d.explanation), thinking, confidenceLine(d)),
    ];
  }
  return [...cards, callout('example', 'Answer (typed)', mine || '(none)', clean(d.committed) ? `**Committed answer:** ${clean(d.committed)}` : '', thinking, confidenceLine(d))];
}

function problemCard(call, result, ctx) {
  const p = posedProblem(call, result);
  const parts = [];
  const item = p.libraryId ? ctx.lookup?.(p.libraryId) : null;
  parts.push(callout('question', 'Problem', p.statement || '(no statement)') + `\n\n${blockId(call.id)}`);
  if (p.libraryId) parts.push(callout('info', 'Figure', item ? `${item.source} ${item.label}`.trim() : `Library problem ${p.libraryId}`));
  return parts;
}

function concludeCard(call, ctx) {
  const a = call.args ?? {};
  if (a.outcome === 'dismissed') return [];
  const [kind, label] = OUTCOMES[a.outcome] ?? ['note', 'Concluded'];
  const meta = [a.rung ? `Hint rung ${a.rung}` : '', a.missClass ? `miss: ${a.missClass}` : '', a.retest ? 'marked for a fresh retest' : ''].filter(Boolean).join(' · ');
  const out = [callout(kind, label, clean(a.verdict), meta)];
  const solution = ctx.solutionFor?.(call.id);
  if (solution) out.push(callout('success-', 'Model solution', solution));
  return out;
}

/**
 * The body of a session's note: an ordered list of blocks (learner messages, tutor prose runs, problem and quiz cards).
 * Consecutive tutor prose in one stretch shares one "CLAUDE" header.
 */
function renderBody(record, opts = {}) {
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const { calls, results, failed } = callTable(messages);
  const blocks = [];
  let prose = [];
  const flush = () => {
    if (prose.length) blocks.push(`> [!abstract] CLAUDE\n\n${prose.join('\n\n')}`);
    prose = [];
  };
  const you = (text, pictures = 0) => {
    flush();
    const pic = pictures ? `*(${pictures === 1 ? 'a picture' : `${pictures} pictures`} attached)*` : '';
    const body = [readableCitations(clean(text)), pic].filter(Boolean).join('\n\n');
    if (body) blocks.push(`> [!quote] YOU\n\n${body}`);
  };
  // The model solution committed at pose time, shown only on the conclusion (never before).
  const solutions = new Map();
  let lastPose = null;
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b?.type !== 'toolCall') continue;
      if (isProblemTool(b.name, results.get(b.id)) && clientVisible(results.get(b.id))) lastPose = posedProblem(calls.get(b.id), results.get(b.id));
      else if (b.name === 'conclude' && lastPose?.modelSolution) solutions.set(b.id, lastPose.modelSolution);
    }
  }
  const ctx = { lookup: opts.lookup, solutionFor: (id) => (clientVisible(results.get(id)) ? solutions.get(id) : '') };

  for (const m of messages) {
    if (m.role === 'user') {
      const { text, pictures } = contentText(m.content);
      you(withoutPageHint(text), pictures);
    } else if (m.role === 'custom') {
      const d = m.details && typeof m.details === 'object' ? m.details : {};
      if (m.customType === 'practice-thinking') {
        flush();
        const t = clean(d.text);
        if (t) blocks.push(callout('example', 'Thinking (typed)', readableCitations(t), Array.isArray(d.images) && d.images.length ? '*(a picture attached)*' : ''));
      } else if (m.customType === 'plugin-problem-submission') {
        flush();
        const sub = typeof d.submission === 'string' ? d.submission : d.submission == null ? '' : JSON.stringify(d.submission);
        blocks.push(callout('example', 'Answer (typed)', sub, clean(d.thinking) ? `**Thinking:** ${clean(d.thinking)}` : ''));
      } else if (m.customType === 'practice-next') {
        you('Next problem.');
      } else if (m.customType === 'problem-dismissed') {
        flush();
        blocks.push(callout('warning', 'Problem skipped', 'The learner discarded the problem without concluding it.'));
      }
    } else if (m.role === 'assistant' && Array.isArray(m.content)) {
      // content order: prose joins the current run; a card closes it
      for (const b of m.content) {
        if (b?.type === 'text' && clean(b.text)) prose.push(clean(b.text));
        else if (b?.type === 'toolCall') {
          if (b.name === 'send_to_user') {
            if (!failed.has(b.id) && clean(b.arguments?.message)) prose.push(clean(b.arguments.message));
            continue;
          }
          const result = results.get(b.id);
          const call = calls.get(b.id);
          let cards = [];
          if (QUESTION_TOOLS.has(b.name)) {
            if (result?.isError) continue;
            cards = questionCards(call, result, { id: b.id });
          } else if (b.name === 'conclude') {
            if (!clientVisible(result)) continue;
            cards = concludeCard(call, ctx);
          } else if (isProblemTool(b.name, result)) {
            if (!clientVisible(result)) continue;
            cards = problemCard(call, result, ctx);
          }
          if (cards.length) {
            flush();
            blocks.push(...cards);
          }
        }
      }
    }
  }
  flush();

  const threads = Array.isArray(record.sideChats) ? record.sideChats : [];
  const side = [];
  for (const t of threads) {
    const msgs = (Array.isArray(t.messages) ? t.messages : []).filter((x) => clean(x.text));
    if (!msgs.length) continue;
    const about = clean(t.anchor?.blockText).replace(/\s+/g, ' ').slice(0, 140);
    side.push(callout('question', 'Side question', about ? `About: ${about}${clean(t.anchor?.blockText).length > 140 ? '…' : ''}` : ''));
    for (const x of msgs) side.push(x.role === 'user' ? `> [!quote] YOU\n\n${readableCitations(clean(x.text))}` : `> [!abstract] CLAUDE\n\n${clean(x.text)}`);
  }
  if (side.length) blocks.push('## Side questions', ...side);
  return blocks;
}

// ── course, name, front matter ───────────────────────────────────────────────────────────────────────────────

/**
 * Which course a session belongs to: its sidebar folder (the imported course folders are named for their course), else
 * the course argument of a course tool call in the transcript (most often, earliest on a tie), else a library problem's
 * course, else a known course code in the title. '' when none applies.
 */
function detectCourse({ folderCourse = '', messages = [], title = '', known = [], libraryCourse } = {}) {
  if (CODE_RE.test(folderCourse)) return { code: folderCourse, via: 'folder' };
  const tally = new Map();
  const bump = (code) => {
    const c = String(code ?? '').trim().toUpperCase();
    if (CODE_RE.test(c)) tally.set(c, (tally.get(c) ?? 0) + 1);
  };
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b?.type !== 'toolCall') continue;
      if (COURSE_TOOLS.has(b.name)) bump(b.arguments?.course);
      else if ((b.name === 'library_get' || b.name === 'library_problem') && libraryCourse) bump(libraryCourse(b.arguments?.id ?? b.arguments?.payload?.libraryId));
    }
  }
  const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return { code: best[0], via: 'tool' };
  const t = CODE_IN_TEXT.exec(String(title ?? '').toUpperCase());
  if (t && (!known.length || known.includes(t[1]))) return { code: t[1], via: 'title' };
  return { code: '', via: '' };
}

/** `folder_aleph_esc194` or a folder named for a course ("ESC194 Calculus I") up the chain, from a source-organization file. */
function folderCourseOf(org, chatId) {
  const folders = Array.isArray(org?.folders) ? org.folders : [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  let id = org?.placements && Object.hasOwn(org.placements, chatId) ? org.placements[chatId]?.folderId : null;
  for (let hops = 0; id && hops < 12; hops++) {
    const f = byId.get(id);
    if (!f) return '';
    const fromId = /^folder_aleph_([a-z]{3}\d{3}[a-z0-9]*)$/.exec(f.id);
    if (fromId) return fromId[1].toUpperCase();
    const fromName = new RegExp(`^(${CODE})\\b`).exec(String(f.name ?? '').trim());
    if (fromName) return fromName[1];
    id = f.parentId;
  }
  return '';
}

const pad = (n) => String(n).padStart(2, '0');
/** The session's local date, YYYY-MM-DD. */
function dateOf(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '1970-01-01' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A title as a file-name tail: no path or Obsidian-link characters, no course code or ellipsis, at most ~48 characters. */
function shortTitle(title, code = '') {
  let t = String(title ?? '')
    .replace(/\s*\(Course:[\s\S]*$/i, '')
    .replace(/[\\/:*?"<>|#^[\]\n\r\t]+/g, ' ')
    .replace(/[….]{1,3}$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (code) for (let i = 0; i < 3; i++) t = t.replace(new RegExp(`^${code}\\b[\\s·:\\-–—]*`, 'i'), '').trim();
  if (t.length > 48) {
    const cut = t.slice(0, 48);
    t = cut.slice(0, Math.max(cut.lastIndexOf(' '), 24)).trim();
  }
  return t.replace(/[\s.,;:\-–—]+$/, '');
}

/** `ESC194 2026-11-25 Limit laws.md`, `ESC194 Practice 2026-11-18 Exam prep.md`; without a course `2026-11-25 Limit laws.md`. */
function noteName({ code, kind, createdAt, title }) {
  const date = dateOf(createdAt);
  const tail = shortTitle(title, code);
  const head = [code, kind === 'practice' ? 'Practice' : '', date].filter(Boolean).join(' ');
  return `${[head, tail].filter(Boolean).join(' ')}.md`;
}

const yamlString = (s) => `"${String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim()}"`;

/** A whole note for a session. `hasContent` is false when the session has nothing the learner saw yet. */
function renderNote(record, opts = {}) {
  const blocks = renderBody(record, opts);
  const kind = record.kind === 'practice' ? 'practice' : 'teach';
  const code = opts.course ?? '';
  const heading = String(record.title ?? '').replace(/\s*\(Course:[\s\S]*$/i, '').trim() || 'Session';
  const head = [
    '---',
    `topic: ${yamlString(heading)}`,
    `date: ${dateOf(record.createdAt)}`,
    'tags: [lesson]',
    'status: in-progress',
    ...(code ? [`course: ${code}`] : []),
    `kind: ${kind}`,
    'source: learnharness',
    `chat: ${record.id}`,
    '---',
    `# ${heading.replace(/\n/g, ' ')}`,
  ].join('\n');
  return { markdown: `${head}\n\n\n${blocks.join('\n\n\n')}\n`, hasContent: blocks.length > 0 };
}

/** Is this file text a note written for this chat? (front matter says source: learnharness and names the chat) */
function ownedBy(text, chatId) {
  const { meta } = frontMatter(String(text ?? ''));
  return meta.source === 'learnharness' && meta.chat === chatId;
}

/**
 * The file this session's note goes in: its already-known file when that is still its own, else the first free name
 * (`name.md`, `name (2).md`, ...); a file that is someone else's note is never taken.
 */
function claimFile(dir, name, chatId, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  const stem = name.replace(/\.md$/, '');
  for (let i = 1; i < 60; i++) {
    const file = path.join(dir, i === 1 ? `${stem}.md` : `${stem} (${i}).md`);
    let text = null;
    try {
      text = readFile(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (text === null || ownedBy(text, chatId)) return file;
  }
  throw new Error(`no free file name for ${name}`);
}

/** Atomic write: a dot-file next to the target, then rename. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ── the writer ───────────────────────────────────────────────────────────────────────────────────────────────

function createNotes({ root, dataDir, learning, vault, library, enabled = () => true, log = () => {}, debounceMs = 1500 }) {
  const indexFile = () => path.join(dataDir(), 'notes-index.json');
  const timers = new Map();

  function organization() {
    return readJson(path.join(learning.directory, 'graph', 'source-organization.json'), null);
  }

  /** Where in the vault a note of this course goes (a course folder only when it exists or is a known course). */
  function folderFor(code) {
    const base = root();
    if (code && (fs.existsSync(path.join(base, 'Courses', code)) || vault.course(code))) return path.join(base, 'Courses', code, 'Lessons');
    return path.join(base, 'Lessons');
  }

  /** Write (or refresh) one session's note. Returns what happened; never throws. */
  function write(chatId) {
    try {
      if (!enabled() || isImported(chatId)) return { skipped: 'off' };
      const base = root();
      if (!base || !fs.existsSync(base)) return { skipped: 'no vault' };
      const record = learning.getSession(chatId);
      if (!record) return { skipped: 'no session' };
      const known = vault.courses().map((c) => c.code);
      const { code } = detectCourse({
        folderCourse: folderCourseOf(organization(), chatId),
        messages: record.messages,
        title: record.title,
        known,
        libraryCourse: (id) => (library.available() ? library.getItem(String(id ?? ''))?.course : ''),
      });
      const lookup = (id) => (library.available() ? library.getItem(id) : null);
      const { markdown, hasContent } = renderNote(record, { course: code, lookup });
      if (!hasContent) return { skipped: 'nothing yet' };
      const index = readJson(indexFile(), {});
      const dir = folderFor(code);
      const known_ = index[chatId]?.file ? path.join(base, index[chatId].file) : '';
      // keep the file name once chosen, unless the session moved to another course folder
      const keep = known_ && path.dirname(known_) === dir;
      const file = keep ? claimFile(dir, path.basename(known_), chatId) : claimFile(dir, noteName({ code, kind: record.kind, createdAt: record.createdAt, title: record.title }), chatId);
      let current = null;
      try {
        current = fs.readFileSync(file, 'utf8');
      } catch {
        /* new file */
      }
      if (current !== markdown) writeAtomic(file, markdown);
      if (known_ && known_ !== file) {
        try {
          if (ownedBy(fs.readFileSync(known_, 'utf8'), chatId)) fs.rmSync(known_);
        } catch {
          /* already gone */
        }
      }
      index[chatId] = { file: path.relative(base, file), course: code, written: new Date().toISOString() };
      writeJson(indexFile(), index);
      return { file: index[chatId].file, course: code, changed: current !== markdown };
    } catch (err) {
      log(`notes: ${String(err?.message ?? err).slice(0, 200)}`);
      return { error: String(err?.message ?? err) };
    }
  }

  /** After a settled turn: re-render once things have been quiet for a moment. */
  function schedule(chatId) {
    if (!enabled() || isImported(chatId)) return;
    clearTimeout(timers.get(chatId));
    const t = setTimeout(() => {
      timers.delete(chatId);
      write(chatId);
    }, debounceMs);
    t.unref?.();
    timers.set(chatId, t);
  }

  function close() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  return { write, schedule, close, folderFor };
}

module.exports = {
  createNotes,
  renderNote,
  renderBody,
  detectCourse,
  folderCourseOf,
  noteName,
  shortTitle,
  dateOf,
  ownedBy,
  claimFile,
  writeAtomic,
  posedLibraryIds,
  callTable,
  isImported,
  quote,
  callout,
};
