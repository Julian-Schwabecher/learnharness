'use strict';
// The next practice problem, prepared in the background while the learner works on the current one.
//
// When the tutor poses a library problem, two candidates are picked from the problem library by rule (one for a right
// answer, one for a wrong or partly right one) and a background worker per candidate writes a cleaned-up statement and
// a complete worked solution, checked against the library's solution picture when there is one. The result is kept per
// session in the plugin's data (prepared/<chatId>.json) and handed to the tutor by the next_problem tool, so after the
// problem is concluded the next one can be posed at once. Each pose gets one preparation; a slot that belongs to an
// older pose, or is older than MAX_AGE_MS, is ignored.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./store.cjs');
const { withheld } = require('./library.cjs');
const { callTable, posedLibraryIds } = require('./transcript.cjs');

const WORKER_ID = 'prepare-problem';
const MAX_AGE_MS = 12 * 3600_000;
const WAIT_MS = 20_000;
const MAX_ATTEMPTS = 2;
/** How long finished worker task records are kept. */
const TASK_KEEP_MS = 2 * 24 * 3600_000;

// ── which problem comes next (pure) ──────────────────────────────────────────────────────────────────────────

/** A rule-of-thumb difficulty by where a problem comes from: exercises < examples < problem sets < quizzes < tests. */
const LEVEL = { textbook: 1, lecture: 2, practice: 2, tutorial: 2, 'problem set': 3, assignment: 3, quiz: 4, test: 5 };
const level = (it) => LEVEL[it.kind] ?? 2;
/** Total order of difficulty: the kind first, then a later year (a later test is the harder one). */
const hardness = (it) => level(it) * 10_000 + (Number(it.year) || 0);

const usable = (it, taken) => !!it && !taken.has(it.id) && !withheld(it) && (it.question.length > 0 || String(it.text ?? '').trim().length >= 20);

/**
 * What counts against a problem besides its distance: no answer on file (so nothing to check the solution against), a
 * crop the library flagged, and covering many topics at once (less focused). It outweighs a few years, never a kind.
 */
const penalty = (it) => (it.answerKind ? 0 : 30) + (it.flags.length ? 5 : 0) + 2 * Math.max(0, it.topics.length - 1);
/** Ties: the original order of the document. */
const tie = (a, b) => String(a.doc).localeCompare(String(b.doc)) || a.seq - b.seq || String(a.id).localeCompare(String(b.id));
const pickMin = (items, score) => [...items].sort((a, b) => score(a) + penalty(a) - (score(b) + penalty(b)) || tie(a, b))[0] ?? null;

/**
 * The two candidates for after `current`.
 *   right: the next notch on the same topic (a harder kind, or a later test), else the next topic of the course;
 *   wrong: the nearest easier problem on the same topic, else a similar one.
 * `itemsFor(topic)` lists a topic's problems; `topicOrder` is the course's topics in course order; `posed` is what the
 * session already posed. Graded work without a posted solution and anything already posed is never picked.
 */
function pickCandidates({ current, topicOrder = [], itemsFor, posed = new Set() }) {
  const taken = new Set([...posed, current.id]);
  const cur = hardness(current);
  const own = [...new Set(current.topics)];
  const pool = new Map();
  for (const t of own) for (const it of itemsFor(t)) if (usable(it, taken)) pool.set(it.id, it);
  const same = [...pool.values()];
  if (!own.length) return { right: null, wrong: null };

  const harder = same.filter((it) => hardness(it) > cur);
  let right = pickMin(harder, (it) => hardness(it) - cur);
  const where = own.map((t) => topicOrder.indexOf(t)).filter((i) => i >= 0);
  if (!right && where.length) {
    for (const t of topicOrder.slice(Math.max(...where) + 1)) {
      const items = itemsFor(t).filter((it) => usable(it, taken));
      if (items.length) {
        right = pickMin(items, (it) => Math.abs(level(it) - level(current)) * 10_000 - (Number(it.year) || 0));
        break;
      }
    }
  }
  if (!right) right = pickMin(same, (it) => Math.abs(hardness(it) - cur));

  const rest = same.filter((it) => it.id !== right?.id);
  const easier = rest.filter((it) => hardness(it) < cur);
  const wrong = pickMin(easier, (it) => cur - hardness(it)) ?? pickMin(rest, (it) => Math.abs(hardness(it) - cur) + (it.doc === current.doc ? 1 : 0));
  return { right, wrong };
}

/** right, partly or wrong from whatever the tutor passed ("right", "solvedWithHints", ...). */
function resultOf(v) {
  const t = String(v ?? '').toLowerCase();
  if (/wrong|incorrect|not right|miss|surrender|moved|fail/.test(t)) return 'wrong';
  if (/part|hint/.test(t)) return 'partly';
  return /right|correct|solved|good|yes/.test(t) ? 'right' : 'wrong';
}
/** Which of the two candidates a result calls for: partly right is treated as wrong (consolidate, don't advance). */
const whichFor = (result) => (resultOf(result) === 'right' ? 'right' : 'wrong');

// ── what is posed in a session (pure) ────────────────────────────────────────────────────────────────────────

/**
 * The newest library problem the tutor posed in the session and whether it is concluded.
 * { callId, libraryId, concluded } or null.
 */
function latestPose(messages) {
  const { results } = callTable(messages);
  let pose = null;
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type !== 'toolCall') continue;
        const r = results.get(b.id);
        if (b.name === 'library_problem' && r && !r.isError && b.arguments?.payload?.libraryId) pose = { callId: b.id, libraryId: String(b.arguments.payload.libraryId), concluded: false };
        else if (b.name === 'conclude' && r && !r.isError && pose) pose = { ...pose, concluded: true };
      }
    } else if (m.role === 'custom' && m.customType === 'problem-dismissed' && pose) pose = { ...pose, concluded: true };
  }
  return pose;
}

// ── the prepared slot (pure reads over plain data) ───────────────────────────────────────────────────────────

/**
 * What next_problem finds for a result: { status: 'ready' | 'pending' | 'failed' | 'none' | 'stale', cand?, reason }.
 * A slot is stale when it belongs to an older pose than the session's newest, is older than maxAgeMs, or its candidate
 * has meanwhile been posed.
 */
function readCandidate(slot, result, { now = Date.now(), maxAgeMs = MAX_AGE_MS, poseKey = '', posed = new Set() } = {}) {
  if (!slot) return { status: 'none', reason: 'nothing was prepared for this session' };
  if (!poseKey || slot.poseKey !== poseKey) return { status: 'stale', reason: 'what was prepared belongs to an earlier problem' };
  if (now - Date.parse(slot.createdAt) > maxAgeMs) return { status: 'stale', reason: 'what was prepared has expired' };
  const which = whichFor(result);
  const cand = slot.candidates?.[which];
  if (!cand) return { status: 'none', reason: slot.reason || `no ${which === 'right' ? 'next-step' : 'easier'} problem was found` };
  if (posed.has(cand.libraryId)) return { status: 'stale', reason: 'that problem has already been posed', cand };
  if (cand.status === 'ready') return { status: 'ready', cand };
  if (cand.status === 'failed') return { status: 'failed', reason: cand.error || 'preparation failed', cand };
  return { status: 'pending', reason: 'still being prepared', cand };
}

/** The slot files under <data>/prepared. */
function createSlots(dataDir) {
  const dir = () => path.join(dataDir(), 'prepared');
  const file = (chatId) => path.join(dir(), `${String(chatId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  return {
    read: (chatId) => readJson(file(chatId), null),
    write: (chatId, slot) => writeJson(file(chatId), slot),
    remove: (chatId) => fs.rmSync(file(chatId), { force: true }),
    list() {
      try {
        return fs.readdirSync(dir()).filter((n) => n.endsWith('.json')).map((n) => ({ chatId: n.slice(0, -5), slot: readJson(path.join(dir(), n), null) }));
      } catch {
        return [];
      }
    },
    /** Remove slots of sessions that are gone and slots past their age. */
    gc(exists, now = Date.now(), maxAgeMs = MAX_AGE_MS) {
      let removed = 0;
      for (const { chatId, slot } of this.list()) {
        if (!slot || !exists(chatId) || now - Date.parse(slot.createdAt) > maxAgeMs) {
          this.remove(chatId);
          removed++;
        }
      }
      return removed;
    },
  };
}

/**
 * The host keeps one record per worker task under <data>/tasks, with the pictures the worker looked at inside it (a few
 * hundred KB each, two per posed problem). Records of tasks that finished long ago are of no use: remove them. Only
 * files older than maxAgeMs are touched, and no task runs that long (timeoutMs is minutes).
 */
function pruneTasks(dataDir, now = Date.now(), maxAgeMs = TASK_KEEP_MS) {
  const dir = path.join(dataDir, 'tasks');
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return 0;
  }
  for (const n of names) {
    try {
      const file = path.join(dir, n);
      if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
        fs.rmSync(file);
        removed++;
      }
    } catch {
      /* gone already */
    }
  }
  return removed;
}

// ── the worker ───────────────────────────────────────────────────────────────────────────────────────────────

// Plain types only: the Claude Code route validates a tool's arguments against its schema itself, and a run that breaks
// a length or enum keyword there ends instead of getting a correction. Limits are checked in validateResult, whose
// message goes back to the model as an ordinary tool result.
const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    statement: { type: 'string', description: 'The problem as the learner should see it: Markdown with LaTeX, the parts labelled as in the original, self-contained. Do not describe the picture.' },
    modelSolution: { type: 'string', description: 'A complete worked solution, moves in order, in LaTeX where there is math, ending in the final answer.' },
    checkedAgainst: { type: 'string', description: 'What the final answer was checked against: "solution picture", "book answer" or "own solution only".' },
    note: { type: 'string', description: 'Optional, a few sentences: a disagreement with the key, an ambiguity, a part you could not read.' },
  },
  required: ['statement', 'modelSolution', 'checkedAgainst'],
};

const CHECKED = ['solution picture', 'book answer', 'own solution only'];
/** The checkedAgainst phrase the worker meant, or '' when it is none of the three. */
const checkedOf = (v) => {
  const t = String(v ?? '').toLowerCase();
  return CHECKED.find((c) => t.includes(c)) ?? (t.includes('book') ? 'book answer' : t.includes('own') ? 'own solution only' : t.includes('solution') ? 'solution picture' : '');
};

const INSTRUCTIONS = [
  'You prepare one practice problem for a tutor who will pose it to a university student.',
  '1. Read the library text you are given and look at the problem picture with the look tool (side "question"): the picture is the truth, the text can be garbled.',
  '2. Write the statement: the problem exactly as the student should see it. Markdown and LaTeX, all givens and parts, labelled as in the original, without its problem number or marks. Never describe the picture and never include the answer.',
  '3. If the problem has a solution or book answer on file, look at it (side "solution") before you finish.',
  '4. Solve the problem yourself, step by step, and write the complete worked solution. Then check your final answer against the solution picture. If they disagree, find out which is wrong: fix yours, or say in the note exactly where the key differs.',
  '5. Submit with submit_result. Be honest in checkedAgainst: "own solution only" when there was nothing to check against.',
].join('\n');

function workerDefinition(library) {
  return {
    id: WORKER_ID,
    instructions: INSTRUCTIONS,
    resultSchema: RESULT_SCHEMA,
    tools: (context) => [
      {
        name: 'look',
        label: 'Look at the picture',
        description: "The library problem's picture: side question = the problem as printed, side solution = its solution or book answer (when there is one).",
        parameters: { type: 'object', properties: { side: { type: 'string', description: '"question" or "solution"' } }, required: ['side'] },
        execute: async (_id, input) => {
          const it = library.getItem(String(context.input?.libraryId ?? ''));
          if (!it || withheld(it)) return { content: [{ type: 'text', text: 'No such problem.' }], details: null };
          const side = String(input?.side ?? '').toLowerCase().startsWith('sol') ? 'solution' : 'question';
          const data = await library.picture(it, side);
          return { content: data ? [{ type: 'image', data, mimeType: 'image/png' }] : [{ type: 'text', text: `This problem has no ${side} picture.` }], details: null };
        },
      },
    ],
    validateResult: (r) => {
      const o = r && typeof r === 'object' ? r : {};
      const statement = String(o.statement ?? '').trim();
      const solution = String(o.modelSolution ?? '').trim();
      if (statement.length < 10) throw new Error('statement is missing: write the problem as the learner should see it');
      if (statement.length > 6000) throw new Error('statement is over 6000 characters: tighten it');
      if (solution.length < 20) throw new Error('modelSolution is too short to be a worked solution');
      if (solution.length > 12000) throw new Error('modelSolution is over 12000 characters: tighten it');
      if (!checkedOf(o.checkedAgainst)) throw new Error('checkedAgainst must be "solution picture", "book answer" or "own solution only"');
    },
  };
}

function promptFor(it) {
  return [
    `Library problem ${it.id} · ${it.course} · ${it.kind} · ${it.source} ${it.label}${it.year ? ` (${it.year})` : ''}`,
    it.topics.length ? `Topics: ${it.topics.join(', ')}` : '',
    it.instruction ? `Instruction: ${it.instruction}` : '',
    `Solution on file: ${it.solution.length ? (it.answerKind === 'solution' ? 'a worked solution (picture)' : 'a book answer (picture)') : 'none'}. Problem picture: ${it.question.length ? 'yes' : 'no (text only)'}.`,
    '',
    'Library text (may be garbled):',
    it.text || '(none: read the picture)',
  ]
    .filter((l, i) => l !== '' || i > 0)
    .join('\n');
}

// ── the preparer ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * deps: { slots, library, learning, workers, model(record) -> Promise<{provider,id,thinkingLevel?} | null>, enabled(),
 *         log(msg), now(), waitMs }.
 * onSettled(chatId) is called after each settled turn of a session; find() is what next_problem reads.
 */
function createPreparer(deps) {
  const { slots, library, learning, workers, log = () => {}, now = Date.now } = deps;
  const starting = new Set();

  const cancel = (slot) => {
    for (const c of Object.values(slot?.candidates ?? {})) {
      if (c?.status === 'pending' && c.taskId) {
        try {
          workers.cancel(c.taskId);
        } catch {
          /* already finished or gone */
        }
      }
    }
  };

  /** Apply a worker outcome to a candidate, if its slot still belongs to the same pose. Idempotent. */
  function apply(chatId, poseKey, which, outcome) {
    const slot = slots.read(chatId);
    const c = slot?.candidates?.[which];
    if (!slot || slot.poseKey !== poseKey || !c || c.status !== 'pending') return;
    if (outcome.status === 'succeeded' && outcome.result && typeof outcome.result === 'object') {
      const r = outcome.result;
      slot.candidates[which] = { ...c, status: 'ready', statement: String(r.statement).trim(), modelSolution: String(r.modelSolution).trim(), checkedAgainst: checkedOf(r.checkedAgainst) || 'own solution only', note: String(r.note ?? '').trim().slice(0, 600), doneAt: new Date(now()).toISOString() };
    } else {
      slot.candidates[which] = { ...c, status: 'failed', error: String(outcome.error?.message ?? outcome.status ?? 'failed').slice(0, 300), doneAt: new Date(now()).toISOString() };
    }
    slots.write(chatId, slot);
  }

  function launch(chatId, slot, which, item, model, attempt) {
    const requestId = `${chatId}:${slot.poseKey}:${which}:${attempt}`;
    const base = { libraryId: item.id, source: `${item.source} ${item.label}`.trim(), kind: item.kind, topics: item.topics, attempts: attempt, startedAt: new Date(now()).toISOString() };
    try {
      const task = workers.start(WORKER_ID, {
        requestId,
        input: { libraryId: item.id, which },
        prompt: promptFor(item),
        model,
        purpose: 'background',
        maxTurns: 8,
        timeoutMs: 6 * 60_000,
      });
      slot.candidates[which] = { ...base, status: 'pending', taskId: task.id };
      const poseKey = slot.poseKey;
      workers
        .wait(task.id)
        .then((outcome) => apply(chatId, poseKey, which, outcome))
        .catch((err) => log(`prepare: ${String(err?.message ?? err).slice(0, 160)}`));
    } catch (err) {
      slot.candidates[which] = { ...base, status: 'failed', error: String(err?.message ?? err).slice(0, 300) };
    }
  }

  async function onSettled(chatId) {
    try {
      if (!deps.enabled() || String(chatId).startsWith('chat_aleph_')) return;
      const record = learning.getSession(chatId);
      if (!record || record.kind !== 'practice') return;
      const pose = latestPose(record.messages);
      if (!pose || pose.concluded) return;
      const slot = slots.read(chatId);
      if (slot && slot.poseKey === pose.callId) return retry(chatId, slot, record);
      if (starting.has(`${chatId}:${pose.callId}`)) return;
      starting.add(`${chatId}:${pose.callId}`);
      try {
        if (slot) cancel(slot);
        await begin(chatId, record, pose);
      } finally {
        starting.delete(`${chatId}:${pose.callId}`);
      }
    } catch (err) {
      log(`prepare: ${String(err?.message ?? err).slice(0, 200)}`);
    }
  }

  async function begin(chatId, record, pose) {
    const current = library.available() ? library.getItem(pose.libraryId) : null;
    const fresh = { version: 1, chatId, poseKey: pose.callId, libraryId: pose.libraryId, course: current?.course ?? '', createdAt: new Date(now()).toISOString(), candidates: { right: null, wrong: null } };
    // reserve this pose's slot first: a second settled-turn event during the awaits below finds it and starts nothing
    slots.write(chatId, fresh);
    if (!current) return void slots.write(chatId, { ...fresh, reason: 'the library problem is not available' });
    const model = await deps.model(record);
    if (!model) return void slots.write(chatId, { ...fresh, reason: 'no model is configured for background preparation' });
    const overview = library.overview(current.course);
    const picks = pickCandidates({
      current,
      topicOrder: overview.topics.map((t) => t.topic),
      itemsFor: (topic) => library.search({ course: current.course, topic, limit: 200 }).items,
      posed: new Set(posedLibraryIds(record.messages)),
    });
    const slot = { ...fresh, model: { provider: model.provider, id: model.id } };
    if (!picks.right && !picks.wrong) slot.reason = 'no other problem on this topic is left in the library';
    for (const which of ['right', 'wrong']) if (picks[which]) launch(chatId, slot, which, picks[which], model, 1);
    slots.write(chatId, slot);
  }

  /** A failed candidate is tried once more on a later settled turn of the same pose. */
  async function retry(chatId, slot, record) {
    const failed = ['right', 'wrong'].filter((w) => slot.candidates?.[w]?.status === 'failed' && slot.candidates[w].attempts < MAX_ATTEMPTS);
    if (!failed.length) return;
    const model = await deps.model(record);
    const live = slots.read(chatId);
    if (!model || !live || live.poseKey !== slot.poseKey) return;
    for (const which of failed) {
      const item = library.getItem(live.candidates[which].libraryId);
      if (item) launch(chatId, live, which, item, model, live.candidates[which].attempts + 1);
    }
    slots.write(chatId, live);
  }

  /** What next_problem returns for a result, waiting a little for a candidate that is still being prepared. */
  async function find(chatId, result, signal) {
    const record = learning.getSession(chatId);
    const pose = record ? latestPose(record.messages) : null;
    const posed = new Set(record ? posedLibraryIds(record.messages) : []);
    const read = () => readCandidate(slots.read(chatId), result, { now: now(), poseKey: pose?.callId ?? '', posed });
    let view = read();
    if (view.status === 'pending' && view.cand.taskId) {
      try {
        const outcome = await workers.wait(view.cand.taskId, AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(deps.waitMs ?? WAIT_MS)]));
        apply(chatId, pose?.callId, whichFor(result), outcome);
      } catch {
        /* timed out or cancelled: say it is not ready */
      }
      view = read();
    }
    return view;
  }

  return { onSettled, find, cancel };
}

module.exports = {
  WORKER_ID,
  MAX_AGE_MS,
  level,
  hardness,
  pickCandidates,
  whichFor,
  resultOf,
  latestPose,
  readCandidate,
  createSlots,
  workerDefinition,
  pruneTasks,
  checkedOf,
  promptFor,
  createPreparer,
};
