'use strict';
// Optional material providers. Nothing here is required: with no provider the plugin works from what the learner pastes
// or uploads. Another plugin (for example a bridge to a course library) can offer more by registering a provider in a
// process-wide registry under Symbol.for('learnharness.exam-prep.providers'), a Map of id -> provider. The plugin API has no
// plugin-to-plugin call, so this is a convention between plugins that trust each other (all plugins are trusted local code).
//
// provider = {
//   id, label,
//   courses?():            [{ code, name }]                              courses it knows
//   topics?(course):       [{ topic, about?, count? }]                   the course's topic list, in course order
//   problems?(course, { topics?, kinds?, query?, limit? }):
//                          [{ id, label, kind, source, topics[], excerpt, hasAnswer, hasPicture }]   past papers, quizzes, exercises
//   problem?(id):          { id, label, kind, source, topics[], text, instruction?, hasAnswer, hasPicture, hasSolutionPicture }
//   picture?(id, side):    { mimeType, data /* base64 */ } | null        side = 'question' | 'solution'
//   examDates?(course):    [{ title, date /* YYYY-MM-DD */ }]            upcoming tests and exams (for example from the course site)
//   practice?(course):     [{ at, topic, outcome: 'right'|'partly'|'wrong', hints }]    earlier practice records
//   mistakes?(course):     [{ id, topic, error, due }]                   open mistakes
//   material?(course):     [{ name, text }]                              course notes / study map to ground the plan
// }
// Every method may be sync or async and may throw: failures are reported as "unavailable", never as an exam-prep failure.
const KEY = Symbol.for('learnharness.exam-prep.providers');

const registry = () => (globalThis[KEY] ??= new Map());

function registerProvider(provider) {
  if (!provider || typeof provider.id !== 'string' || !provider.id) throw new Error('A provider needs an id.');
  registry().set(provider.id, provider);
  return () => {
    if (registry().get(provider.id) === provider) registry().delete(provider.id);
  };
}

const METHODS = ['courses', 'topics', 'problems', 'problem', 'picture', 'examDates', 'practice', 'mistakes', 'material'];
const providers = () => [...registry().values()];

async function attempt(promise, timeoutMs = 20_000) {
  let timer;
  try {
    return await Promise.race([Promise.resolve(promise), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out')), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ask every provider that has `method`; a provider that throws contributes nothing and its error is returned. */
async function each(method, ...args) {
  const out = [];
  const errors = [];
  for (const p of providers()) {
    if (typeof p[method] !== 'function') continue;
    try {
      out.push({ provider: p, value: await attempt(p[method](...args)) });
    } catch (error) {
      errors.push(`${p.label || p.id}: ${String(error?.message ?? error).slice(0, 160)}`);
    }
  }
  return { results: out, errors };
}

/** A reference that names its provider, so a later picture or problem call goes to the right one. */
const makeRef = (providerId, id) => `${providerId}|${id}`;
function splitRef(ref) {
  const s = String(ref ?? '');
  const i = s.indexOf('|');
  if (i <= 0) return null;
  return { providerId: s.slice(0, i), id: s.slice(i + 1) };
}
const byRef = (ref) => {
  const r = splitRef(ref);
  const p = r ? registry().get(r.providerId) : undefined;
  return p && r ? { provider: p, id: r.id } : null;
};

function describe() {
  return providers().map((p) => ({ id: p.id, label: p.label || p.id, methods: METHODS.filter((m) => typeof p[m] === 'function') }));
}

async function courses() {
  const { results } = await each('courses');
  const seen = new Map();
  for (const { provider, value } of results) for (const c of value ?? []) if (c?.code && !seen.has(c.code)) seen.set(c.code, { code: String(c.code), name: String(c.name ?? ''), provider: provider.id });
  return [...seen.values()];
}

const topics = async (course) => (await each('topics', course)).results.flatMap(({ value }) => (value ?? []).map((t) => ({ topic: String(t.topic), about: String(t.about ?? ''), count: Number(t.count ?? 0) })));

async function problems(course, opts = {}) {
  const { results } = await each('problems', course, opts);
  return results.flatMap(({ provider, value }) => (value ?? []).map((p) => ({ ...p, ref: makeRef(provider.id, p.id), providerId: provider.id })));
}

async function problem(ref) {
  const r = byRef(ref);
  if (!r || typeof r.provider.problem !== 'function') return null;
  const value = await attempt(r.provider.problem(r.id));
  return value ? { ...value, ref: makeRef(r.provider.id, value.id), providerId: r.provider.id } : null;
}

async function picture(ref, side = 'question') {
  const r = byRef(ref);
  if (!r || typeof r.provider.picture !== 'function') return null;
  return (await attempt(r.provider.picture(r.id, side), 60_000)) ?? null;
}

const examDates = async (course) => (await each('examDates', course)).results.flatMap(({ provider, value }) => (value ?? []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d?.date))).map((d) => ({ title: String(d.title ?? ''), date: String(d.date), provider: provider.id })));
const practice = async (course) => (await each('practice', course)).results.flatMap(({ value }) => value ?? []);
const mistakes = async (course) => (await each('mistakes', course)).results.flatMap(({ value }) => value ?? []);
const material = async (course) => (await each('material', course)).results.flatMap(({ value }) => value ?? []);

module.exports = { KEY, registerProvider, describe, providers, courses, topics, problems, problem, picture, examDates, practice, mistakes, material, makeRef, splitRef, METHODS };
