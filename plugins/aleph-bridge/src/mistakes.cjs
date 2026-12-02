'use strict';
// The mistake log, ported from Aleph (mcp/src/mistakes.ts): each mistake comes back as a fresh problem after 1, 7 and
// 21 days (local calendar days, due from midnight), and retires after right answers in 3 separate sessions; a miss
// starts it over the next day. Stored as {mistakes: [...]} in the plugin's data directory (imported from Aleph's
// .learn/mistakes.json with the same fields).
const path = require('node:path');
const { readJson, writeJson } = require('./store.cjs');

const INTERVAL_DAYS = [1, 7, 21];
const RETIRE_AFTER = 3;
const COURSE_RE = /^[A-Z]{3}\d{3}[A-Z0-9]*$/;

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const iso = (ms) => new Date(ms).toISOString();
/** Local midnight `days` calendar days after `ms`. */
const dueAfter = (ms, days) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return d.toISOString();
};
const sameText = (x, problem) => norm(x.problem).toLowerCase() === norm(problem).toLowerCase();

function createMistakes(dataDir) {
  const file = () => path.join(dataDir(), 'mistakes.json');
  const load = () => {
    const l = readJson(file(), null);
    return l && Array.isArray(l.mistakes) ? l : { mistakes: [] };
  };
  const save = (l) => writeJson(file(), l);

  const isDue = (x, now = Date.now()) => (x.retired ? !!x.sweepDue && Date.parse(x.sweepDue) <= now : Date.parse(x.due) <= now);

  function add(m, now = Date.now()) {
    const retest = String(m.source ?? '').match(/re-test of (m\d+)/i)?.[1]?.toLowerCase();
    if (retest) throw new Error(`Not added: this was a re-test of ${retest}, so record the miss on that entry instead (action result, id ${retest}, correct false).`);
    const course = norm(m.course).toUpperCase();
    if (!COURSE_RE.test(course)) throw new Error(`not a course code: "${m.course}"`);
    if (!norm(m.problem) || !norm(m.error)) throw new Error('add needs the problem and the error');
    const l = load();
    const same = l.mistakes.find((x) => !x.retired && x.course === course && sameText(x, m.problem));
    if (same) {
      same.error = norm(m.error);
      same.topic = norm(m.topic) || same.topic;
      if (m.source && !same.source) same.source = norm(m.source);
      if (m.confidence) same.confidence = m.confidence;
      same.due = dueAfter(now, INTERVAL_DAYS[0]);
      same.streak = 0;
      same.sessions = [];
      save(l);
      return { entry: same, updated: true };
    }
    const n = l.mistakes.reduce((mx, x) => Math.max(mx, Number(String(x.id).slice(1)) || 0), 0) + 1;
    const entry = {
      id: `m${n}`,
      course,
      topic: norm(m.topic),
      problem: norm(m.problem),
      error: norm(m.error),
      ...(m.source ? { source: norm(m.source) } : {}),
      ...(m.confidence ? { confidence: m.confidence } : {}),
      ...(m.kind && m.kind !== 'error' ? { kind: m.kind } : {}),
      added: iso(now),
      due: dueAfter(now, INTERVAL_DAYS[0]),
      streak: 0,
      sessions: [],
      history: [],
    };
    l.mistakes.push(entry);
    save(l);
    return { entry, updated: false };
  }

  /** Due entries: confidently wrong ones first, then swept ones, then by due time. */
  function due(course, now = Date.now(), limit = 3) {
    const c = course ? norm(course).toUpperCase() : '';
    const mine = load().mistakes.filter((x) => !c || x.course === c);
    const rank = (x) => (x.confidence === 'high' ? 0 : x.retired ? 1 : 2);
    const list = mine.filter((x) => isDue(x, now)).sort((a, b) => rank(a) - rank(b) || Date.parse(a.sweepDue ?? a.due) - Date.parse(b.sweepDue ?? b.due));
    return { due: list.slice(0, limit), dueCount: list.length, open: mine.filter((x) => !x.retired).length };
  }

  function result(id, correct, session = '', now = Date.now()) {
    const l = load();
    const m = l.mistakes.find((x) => x.id === String(id).trim().toLowerCase());
    if (!m) return null;
    m.history.push({ at: iso(now), correct: !!correct, ...(session ? { session } : {}) });
    const swept = !!m.retired && !!m.sweepDue;
    delete m.sweepDue;
    if (swept && correct) {
      save(l);
      return m;
    }
    if (correct) {
      if (!session || !m.sessions.includes(session)) {
        m.sessions.push(session || iso(now));
        m.streak += 1;
      }
      if (m.sessions.length >= RETIRE_AFTER) m.retired = iso(now);
      m.due = dueAfter(now, INTERVAL_DAYS[Math.min(m.streak, INTERVAL_DAYS.length - 1)]);
    } else {
      m.streak = 0;
      m.sessions = [];
      m.due = dueAfter(now, INTERVAL_DAYS[0]);
      delete m.retired;
    }
    save(l);
    return m;
  }

  /** Before a test: retired entries on its topics come back once. */
  function sweep(course, ids, test, now = Date.now()) {
    const l = load();
    const label = norm(test);
    const swept = [];
    const skipped = [];
    for (const id of ids.map((x) => String(x).trim().toLowerCase())) {
      const m = l.mistakes.find((x) => x.id === id && x.course === norm(course).toUpperCase());
      if (!m || !m.retired || m.sweptFor?.includes(label)) {
        skipped.push(id);
        continue;
      }
      m.sweepDue = iso(now);
      m.sweptFor = [...(m.sweptFor ?? []), label];
      swept.push(m);
    }
    if (swept.length) save(l);
    return { swept, skipped };
  }

  const list = (course) => load().mistakes.filter((x) => !course || x.course === norm(course).toUpperCase());

  return { add, due, result, sweep, list, isDue, file };
}

/** One line per entry, as the tutor reads it. */
function describe(m) {
  const when = m.retired ? `retired ${m.retired.slice(0, 10)}` : `due ${m.due.slice(0, 10)}`;
  return `${m.id} · ${m.course} · ${m.topic || 'no topic'} · ${when} · right in ${m.sessions?.length ?? 0}/${RETIRE_AFTER} sessions${m.confidence ? ` · was ${m.confidence}-confidence` : ''}\n  problem: ${m.problem}\n  error: ${m.error}${m.source ? `\n  source: ${m.source}` : ''}`;
}

module.exports = { createMistakes, describe, INTERVAL_DAYS, RETIRE_AFTER };
