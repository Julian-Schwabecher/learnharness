'use strict';
// Lets the exam-prep plugin (if it is installed and enabled) use this learner's course data: past tests and exercises from the
// problem library with their pictures, the course topic list, exam dates from Quercus, practice records, open mistakes and
// the study map. exam-prep never depends on it: the provider is only offered through a process-wide registry (a convention, since
// plugin API v1 has no plugin-to-plugin call). Graded work without a posted solution is never offered.
const { withheld } = require('./library.cjs');

const REGISTRY = Symbol.for('learnharness.exam-prep.providers');
const EXAMISH = /\b(exam|midterm|final|test)\b/i;
/** Midterm re-grade requests and the like are course admin, not an exam to prepare for. */
const NOT_AN_EXAM = /re-?grade|improvement|request|survey|feedback/i;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const excerpt = (it, n = 240) => {
  const t = String(it.text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** Exam-like lines of the hub's deadline list ("- **Wed Dec 2 17:00** · ESC194 · Midterm — test · ..."), with ISO dates. */
function examDatesFrom(text, course, now = new Date()) {
  const c = String(course).toUpperCase();
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^- \*\*(?:\w{3}) (\w{3}) (\d{1,2})(?: [\d:–-]+)?\*\* · ([A-Z0-9]+) · (.+?) — (\w[\w ]*?)(?: · |$)/.exec(line);
    if (!m || m[3] !== c) continue;
    const month = MONTHS[m[1].toLowerCase()];
    if (month === undefined) continue;
    const title = m[4].trim();
    if ((!EXAMISH.test(title) && !EXAMISH.test(m[5])) || NOT_AN_EXAM.test(title)) continue;
    let year = now.getFullYear();
    const guess = new Date(year, month, Number(m[2]));
    if (guess.getTime() < now.getTime() - 60 * 86_400_000) year += 1;
    if (new Date(year, month, Number(m[2]), 23, 59).getTime() < now.getTime()) continue; // only upcoming ones
    out.push({ title, date: `${year}-${String(month + 1).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}` });
  }
  return out;
}

function createExamProvider({ library, vault, hub, mistakes, practice, deadlines }) {
  const course = (c) => String(c ?? '').toUpperCase();
  return {
    id: 'aleph-bridge',
    label: 'Aleph course library',
    courses: () => vault.courses().map((c) => ({ code: c.code, name: c.name })),
    topics: (c) => (library.available() ? library.overview(course(c)).topics.map((t) => ({ topic: t.topic, about: t.about, count: t.count })) : []),
    problems: (c, opts = {}) => {
      if (!library.available()) return [];
      const kinds = opts.kinds?.length ? opts.kinds : [undefined];
      const topics = opts.topics?.length ? opts.topics : [undefined];
      const limit = Math.max(1, Math.min(Number(opts.limit) || 20, 60));
      const seen = new Map();
      for (const topic of topics) {
        for (const kind of kinds) {
          const r = library.search({ course: course(c), topic, kind, query: opts.query, limit, withAnswer: false });
          for (const it of r.items) if (!withheld(it) && !seen.has(it.id)) seen.set(it.id, it);
          if (seen.size >= limit) break;
        }
        if (seen.size >= limit) break;
      }
      return [...seen.values()].slice(0, limit).map((it) => ({ id: it.id, label: it.label, kind: it.kind, source: it.source, topics: it.topics, excerpt: excerpt(it), hasAnswer: Boolean(it.answerKind), hasPicture: it.question.length > 0 }));
    },
    problem: (id) => {
      const it = library.getItem(String(id));
      if (!it || withheld(it)) return null;
      return { id: it.id, label: it.label, kind: it.kind, source: it.source, topics: it.topics, text: it.text, instruction: it.instruction, hasAnswer: Boolean(it.answerKind), hasPicture: it.question.length > 0, hasSolutionPicture: it.solution.length > 0 };
    },
    picture: async (id, side) => {
      const it = library.getItem(String(id));
      if (!it || withheld(it)) return null;
      const data = await library.picture(it, side === 'solution' ? 'solution' : 'question');
      return data ? { mimeType: 'image/png', data } : null;
    },
    examDates: async (c) => examDatesFrom(await deadlines(course(c)), c),
    practice: (c) => practice.records().filter((r) => course(r.course) === course(c)).map((r) => ({ at: r.at, topic: String(r.topic ?? ''), outcome: r.result === 'right' ? 'right' : r.result === 'partly' ? 'partly' : r.result === 'wrong' ? 'wrong' : 'other', hints: Number(r.hints ?? 0) })),
    mistakes: (c) => mistakes.list(course(c)).filter((m) => !m.retired).map((m) => ({ id: m.id, topic: m.topic, error: m.error, due: m.due })),
    material: (c) => {
      const map = vault.studyMap(course(c));
      if (!map) return [];
      return [{ name: `${course(c)} study map`, text: map.sections.map((s) => `## ${s.title}\n${s.text}`).join('\n\n').slice(0, 30_000) }];
    },
  };
}

/** Offer the provider; returns the function that withdraws it. */
function offerExamProvider(provider) {
  const registry = (globalThis[REGISTRY] ??= new Map());
  registry.set(provider.id, provider);
  return () => {
    if (registry.get(provider.id) === provider) registry.delete(provider.id);
  };
}

module.exports = { createExamProvider, offerExamProvider, examDatesFrom, REGISTRY };
