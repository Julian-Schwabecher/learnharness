'use strict';
// The learner's Obsidian vault as Aleph left it: a study map per course (Courses/<CODE> <Name>.md, front matter + sections
// such as "Where the course is", "Coming up", "What you need to learn"), lesson notes (Courses/<CODE>/Lessons/*.md) and
// discussion notes (Courses/<CODE>/Discussions/*.md). Read-only here; the only thing the plugin writes into the vault is
// its own lesson notes (notes.cjs), each marked with `source: learnharness` in its front matter.
const fs = require('node:fs');
const path = require('node:path');

const CODE_RE = /^([A-Z]{3}\d{3}[A-Z0-9]*) (.+)\.md$/;

function frontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { meta, body: text.slice(m[0].length) };
}

/** Markdown split at "## " headings (a "### " stays inside its section). */
function sections(body) {
  const out = [];
  let current = { title: '', lines: [] };
  for (const line of body.split('\n')) {
    const h = /^## (.+)$/.exec(line);
    if (h) {
      out.push(current);
      current = { title: h[1].trim(), lines: [] };
    } else current.lines.push(line);
  }
  out.push(current);
  return out.filter((s) => s.title || s.lines.join('').trim()).map((s) => ({ title: s.title, text: s.lines.join('\n').trim() }));
}

function createVault(root) {
  const coursesDir = () => path.join(root(), 'Courses');

  /** The courses that have a study map, with their names. */
  function courses() {
    let names = [];
    try {
      names = fs.readdirSync(coursesDir());
    } catch {
      return [];
    }
    return names
      .map((n) => CODE_RE.exec(n))
      .filter(Boolean)
      .map((m) => ({ code: m[1], name: m[2], file: path.join(coursesDir(), `${m[1]} ${m[2]}.md`) }))
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  function course(code) {
    return courses().find((c) => c.code === String(code ?? '').trim().toUpperCase()) ?? null;
  }

  function studyMap(code) {
    const c = course(code);
    if (!c) return null;
    const { meta, body } = frontMatter(fs.readFileSync(c.file, 'utf8'));
    return { ...c, meta, sections: sections(body) };
  }

  /** A section whose title contains the words (case-insensitive), e.g. "coming up". */
  function mapSection(code, wanted) {
    const map = studyMap(code);
    if (!map) return null;
    const w = String(wanted).toLowerCase();
    return map.sections.find((s) => s.title.toLowerCase().includes(w)) ?? null;
  }

  /** Lesson and discussion notes of a course, newest first; with a query, only those whose title or text has it. */
  function notes(code, query) {
    const c = String(code ?? '').toUpperCase();
    const out = [];
    for (const folder of ['Lessons', 'Discussions']) {
      const dir = path.join(coursesDir(), c, folder);
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.md'));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(dir, name);
        const text = fs.readFileSync(file, 'utf8');
        const { meta } = frontMatter(text);
        out.push({ name: name.replace(/\.md$/, ''), folder, file, date: meta.date ?? '', topic: meta.topic ?? '', size: text.length, text });
      }
    }
    const q = String(query ?? '').trim().toLowerCase();
    const words = q ? q.split(/\s+/) : [];
    const hits = words.length ? out.filter((n) => words.every((w) => `${n.name} ${n.topic} ${n.text}`.toLowerCase().includes(w))) : out;
    return hits.sort((a, b) => (String(a.date || a.name) < String(b.date || b.name) ? 1 : -1));
  }

  function note(code, name) {
    const wanted = String(name ?? '').replace(/\.md$/, '').trim().toLowerCase();
    return notes(code).find((n) => n.name.toLowerCase() === wanted) ?? notes(code).find((n) => n.name.toLowerCase().includes(wanted)) ?? null;
  }

  return { courses, course, studyMap, mapSection, notes, note, root };
}

module.exports = { createVault, frontMatter, sections };
