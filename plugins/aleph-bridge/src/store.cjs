'use strict';
// Small file helpers for the plugin's own data directory: atomic JSON writes, JSONL read/append.
const fs = require('node:fs');
const path = require('node:path');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Temp file + rename, so a reader never sees half a file. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

/** Every parseable line of a JSONL file; a broken line is skipped, not fatal. */
function readJsonl(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip */
    }
  }
  return out;
}

function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

/** Cut long text for a tool result, saying that it was cut. */
function bounded(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}\n\n[… cut at ${max} of ${s.length} characters]`;
}

module.exports = { readJson, writeJson, readJsonl, appendJsonl, bounded };
