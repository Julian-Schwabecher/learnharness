'use strict';
// Small helpers: atomic JSON files in the plugin's own data directory, ids, dates, text bounds.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback;
    // A file that exists but does not parse is never silently replaced by the fallback on the next write.
    throw new Error(`${path.basename(file)} could not be read (${String(error.message).slice(0, 120)}). Nothing was changed.`);
  }
}

/** Temp file + rename, so a reader never sees half a file. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

const newId = () => crypto.randomUUID();
const shortId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 6);
const nowIso = () => new Date().toISOString();
const str = (v, max = 400) => String(v ?? '').trim().slice(0, max);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const half = (n) => Math.round(n * 2) / 2;
const bounded = (text, max) => (String(text).length > max ? `${String(text).slice(0, max)}\n[... ${String(text).length - max} more characters]` : String(text));

/** Ids that become file names or are echoed back by the frontend must be plain. */
function safeId(value, label = 'id') {
  const s = String(value ?? '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw new Error(`Invalid ${label}.`);
  return s;
}

/** Whole days from today to an ISO date (YYYY-MM-DD), in the learner's local calendar; null without a date. */
function daysUntil(isoDate, now = new Date()) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = Date.UTC(y, m - 1, d);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - today) / DAY_MS);
}

/** Serial queue per key so two requests never interleave a read-modify-write of the same file. */
function createQueue() {
  let tail = Promise.resolve();
  return (work) => {
    const run = tail.then(work, work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

module.exports = { DAY_MS, HOUR_MS, readJson, writeJson, newId, shortId, nowIso, str, clamp, half, bounded, safeId, daysUntil, createQueue };
