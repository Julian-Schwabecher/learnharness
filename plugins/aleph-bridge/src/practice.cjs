'use strict';
// Practice history: Aleph's .learn/practice.jsonl (imported) plus what the tutor logs here with practice_log.
// A line {amend: <record at>, ...fields} corrects an earlier record, as in Aleph.
const path = require('node:path');
const { readJsonl, appendJsonl } = require('./store.cjs');

const RESULTS = ['right', 'partly', 'wrong', 'dontknow', 'unanswered'];

function createPractice(dataDir) {
  const file = () => path.join(dataDir(), 'practice.jsonl');

  function records() {
    const lines = readJsonl(file());
    const byAt = new Map();
    const out = [];
    for (const line of lines) {
      if (line && typeof line.amend === 'string') {
        const target = byAt.get(line.amend);
        if (target) {
          const { amend: _a, ...fields } = line;
          Object.assign(target, fields);
        }
        continue;
      }
      if (!line || typeof line.at !== 'string') continue;
      const rec = { ...line };
      byAt.set(rec.at, rec);
      out.push(rec);
    }
    return out;
  }

  function log(rec, now = Date.now()) {
    const entry = { at: new Date(now).toISOString(), ...rec };
    appendJsonl(file(), entry);
    return entry;
  }

  /** Recent records for a course (newest first), and per-topic tallies over all of them. */
  function history(course, topic, limit = 12) {
    const c = String(course ?? '').toUpperCase();
    const t = String(topic ?? '').toLowerCase();
    const mine = records().filter((r) => (!c || String(r.course).toUpperCase() === c) && (!t || String(r.topic ?? '').toLowerCase().includes(t)));
    const tallies = new Map();
    for (const r of mine) {
      const key = String(r.topic ?? 'no topic');
      const row = tallies.get(key) ?? { topic: key, right: 0, partly: 0, wrong: 0, other: 0, last: '' };
      if (r.result === 'right') row.right++;
      else if (r.result === 'partly') row.partly++;
      else if (r.result === 'wrong') row.wrong++;
      else row.other++;
      if (r.at > row.last) row.last = r.at;
      tallies.set(key, row);
    }
    const recent = [...mine].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, Math.max(1, Math.min(limit, 50)));
    const topics = [...tallies.values()].sort((a, b) => (a.last < b.last ? 1 : -1));
    return { total: mine.length, recent, topics };
  }

  return { records, log, history, file };
}

function describeRecord(r) {
  const bits = [r.at.slice(0, 10), r.course, r.topic, r.result, r.mode, r.assisted ? 'with help' : '', r.hints ? `${r.hints} hints` : '', r.confidence ? `confidence ${r.confidence}` : ''].filter(Boolean);
  const extra = [r.miss ? `miss: ${r.miss}` : '', r.shaky?.length ? `shaky: ${[].concat(r.shaky).join(', ')}` : '', r.libraryId ? `library ${r.libraryId}` : ''].filter(Boolean);
  return `- ${bits.join(' · ')}\n  ${String(r.problem ?? '').slice(0, 240)}${extra.length ? `\n  ${extra.join(' · ')}` : ''}`;
}

module.exports = { createPractice, describeRecord, RESULTS };
