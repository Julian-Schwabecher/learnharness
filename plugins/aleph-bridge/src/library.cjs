'use strict';
// The learner's problem library, as Aleph built it (copied into the plugin's data, textbooks/library): past tests, quizzes, problem sets,
// tutorials, lecture examples and textbook exercises per course, in index.sqlite (items + an FTS5 table) with each
// problem's picture as crop boxes into PDFs. Read-only here: the plugin never writes the index or Aleph's cache;
// pictures it renders go to its own cache directory. Ported from Aleph's mcp/src/library-store.ts and library-render.ts.
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KINDS = ['test', 'quiz', 'tutorial', 'problem set', 'practice', 'assignment', 'lecture', 'textbook'];
/** Wide enough to read a problem on a large screen, small enough to load quickly. */
const WIDTH_PX = 1100;
const MAX_RUNNING = 3;

const num = (v) => Number(v ?? 0);
const list = (v) => {
  try {
    const parsed = JSON.parse(String(v ?? '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

function fromRow(r) {
  return {
    id: String(r.id),
    course: String(r.course),
    kind: String(r.kind),
    source: String(r.source ?? ''),
    label: String(r.label ?? ''),
    doc: String(r.doc ?? ''),
    year: num(r.year),
    seq: num(r.seq),
    rank: num(r.rank),
    topics: list(r.topics),
    text: String(r.text ?? ''),
    instruction: String(r.instruction ?? ''),
    assigned: !!num(r.assigned),
    listed: String(r.listed ?? ''),
    inScope: !!num(r.in_scope),
    question: list(r.question),
    solution: list(r.solution),
    answerKind: String(r.answer_kind ?? ''),
    aspect: num(r.aspect),
    flags: list(r.flags),
  };
}

/** Graded work whose solution is not posted: never pulled for practice, never answered. */
const withheld = (it) => it.assigned && it.answerKind !== 'solution';

function createLibrary({ dir, cacheDir, pdftoppm = 'pdftoppm', rsvg = 'rsvg-convert' }) {
  const indexFile = () => path.join(dir(), 'index.sqlite');
  let db = null;
  let openedFor = '';

  /** The index, reopened when the file is rebuilt (Aleph's build swaps in a new file). Null when there is none. */
  function open() {
    const file = indexFile();
    let stamp = '';
    try {
      const st = fs.statSync(file);
      stamp = `${file}:${st.ino}:${st.mtimeMs}`;
    } catch {
      db?.close();
      db = null;
      openedFor = '';
      return null;
    }
    if (db && openedFor === stamp) return db;
    db?.close();
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    openedFor = stamp;
    return db;
  }

  function reading(fallback, read) {
    const d = open();
    if (!d) return fallback;
    return read(d);
  }

  const available = () => fs.existsSync(indexFile());

  const getItem = (id) =>
    reading(null, (d) => {
      const r = d.prepare('SELECT * FROM items WHERE id = ?').get(String(id));
      return r ? fromRow(r) : null;
    });

  function courses() {
    return reading([], (d) => d.prepare('SELECT course, count(*) AS n FROM items WHERE in_scope = 1 GROUP BY course ORDER BY course').all().map((r) => ({ course: String(r.course), count: num(r.n) })));
  }

  /** Same order and word fallbacks as Aleph's searchLibrary: phrase, then all words, then any word. */
  function search(q) {
    return reading({ items: [], total: 0 }, (d) => {
      const where = ['i.course = ?'];
      const args = [String(q.course).toUpperCase()];
      if (q.kind) {
        where.push('i.kind = ?');
        args.push(q.kind);
      }
      if (q.doc) {
        where.push('i.doc = ?');
        args.push(q.doc);
      }
      if (q.topic) {
        where.push('i.id IN (SELECT id FROM item_topics WHERE course = ? AND topic = ?)');
        args.push(String(q.course).toUpperCase(), q.topic);
      }
      if (q.withAnswer) where.push("i.answer_kind != ''");
      if (!q.includeOutside) where.push('i.in_scope = 1');
      if (!q.includeAssigned) where.push("(i.assigned = 0 OR i.answer_kind = 'solution')");
      if (q.without?.length) {
        where.push('i.id NOT IN (SELECT value FROM json_each(?))');
        args.push(JSON.stringify(q.without));
      }
      const limit = Math.max(1, Math.min(q.limit ?? 40, 200));
      const offset = Math.max(0, q.offset ?? 0);
      const words = String(q.query ?? '').normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [];
      if (!words.length) {
        const cond = where.join(' AND ');
        const total = num(d.prepare(`SELECT count(*) AS n FROM items i WHERE ${cond}`).get(...args).n);
        const rows = d.prepare(`SELECT i.* FROM items i WHERE ${cond} ORDER BY i.rank, i.year DESC, i.doc, i.seq LIMIT ? OFFSET ?`).all(...args, limit, offset);
        return { items: rows.map(fromRow), total };
      }
      const quoted = words.map((w) => `"${w}"`);
      const tries = words.length === 1 ? [quoted[0]] : [`"${words.join(' ')}"`, quoted.join(' '), quoted.join(' OR ')];
      for (const m of tries) {
        const cond = ['item_text MATCH ?', ...where].join(' AND ');
        const from = 'item_text JOIN items i ON i.id = item_text.id';
        const total = num(d.prepare(`SELECT count(*) AS n FROM ${from} WHERE ${cond}`).get(m, ...args).n);
        if (!total) continue;
        const rows = d.prepare(`SELECT i.* FROM ${from} WHERE ${cond} ORDER BY bm25(item_text) + 0.6 * i.rank, i.year DESC, i.seq LIMIT ? OFFSET ?`).all(m, ...args, limit, offset);
        return { items: rows.map(fromRow), total };
      }
      return { items: [], total: 0 };
    });
  }

  /** What a course's library holds: counts by kind, topics in course order, and its documents. */
  function overview(course) {
    const c = String(course).toUpperCase();
    return reading({ course: c, total: 0, kinds: [], topics: [], docs: [] }, (d) => {
      const inScope = 'course = ? AND in_scope = 1';
      const total = num(d.prepare(`SELECT count(*) AS n FROM items WHERE ${inScope}`).get(c).n);
      const kinds = d.prepare(`SELECT kind, count(*) AS count FROM items WHERE ${inScope} GROUP BY kind ORDER BY min(rank)`).all(c).map((k) => ({ kind: String(k.kind), count: num(k.count) }));
      const topics = d
        .prepare('SELECT c.topic, c.about, (SELECT count(*) FROM item_topics t JOIN items i ON i.id = t.id WHERE t.course = c.course AND t.topic = c.topic AND i.in_scope = 1) AS count FROM course_topics c WHERE c.course = ? ORDER BY c.ord')
        .all(c)
        .map((t) => ({ topic: String(t.topic), about: String(t.about ?? ''), count: num(t.count) }));
      const docs = d
        .prepare("SELECT doc, source, kind, count(*) AS count FROM items WHERE course = ? AND kind != 'textbook' GROUP BY doc ORDER BY min(rank), year DESC, source")
        .all(c)
        .map((r) => ({ doc: String(r.doc), source: String(r.source ?? ''), kind: String(r.kind), count: num(r.count) }));
      return { course: c, total, kinds, topics, docs };
    });
  }

  // ── pictures ──────────────────────────────────────────────────────────────────────────────────────────────
  const textbooksRoot = () => path.dirname(dir());
  const pdfOf = (box) => (String(box.file).startsWith('book:') ? path.join(textbooksRoot(), 'files', `${String(box.file).slice(5)}.pdf`) : path.join(dir(), box.file));
  const keyOf = (boxes) => crypto.createHash('sha1').update(JSON.stringify(boxes)).digest('hex').slice(0, 20);

  const waiting = [];
  let active = 0;
  function queued(job) {
    return new Promise((resolve, reject) => {
      const go = () => {
        active++;
        job()
          .then(resolve, reject)
          .finally(() => {
            active--;
            waiting.shift()?.();
          });
      };
      if (active < MAX_RUNNING) go();
      else waiting.push(go);
    });
  }

  function run(bin, args) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: 90_000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) =>
        err ? reject(new Error(`${path.basename(bin)}: ${String(stderr || err.message).trim().split('\n')[0]}`)) : resolve(),
      );
    });
  }

  async function renderOne(box, out) {
    const dpi = Math.max(110, Math.min(300, Math.round((WIDTH_PX * 72) / Math.max(box.w, 1))));
    const px = (pt) => Math.max(1, Math.round((pt * dpi) / 72));
    const size = { w: px(box.w), h: px(box.h) };
    if (fs.existsSync(`${out}.png`)) return size;
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    await run(pdftoppm, ['-png', '-singlefile', '-r', String(dpi), '-f', String(box.page), '-l', String(box.page), '-x', String(px(box.x)), '-y', String(px(box.y)), '-W', String(size.w), '-H', String(size.h), pdfOf(box), tmp]);
    fs.renameSync(`${tmp}.png`, `${out}.png`);
    return size;
  }

  const inFlight = new Map();

  /** Boxes in order as one PNG file: Aleph's cached copy when it has one, else rendered into the plugin's cache. */
  function renderBoxes(boxes) {
    const key = keyOf(boxes);
    const aleph = path.join(dir(), 'cache', `${key}.png`);
    if (fs.existsSync(aleph)) return Promise.resolve(aleph);
    const out = path.join(cacheDir(), key);
    if (fs.existsSync(`${out}.png`)) return Promise.resolve(`${out}.png`);
    const pending = inFlight.get(key);
    if (pending) return pending;
    const job = queued(async () => {
      fs.mkdirSync(cacheDir(), { recursive: true });
      if (boxes.length === 1) {
        await renderOne(boxes[0], out);
        return `${out}.png`;
      }
      const parts = [];
      for (let i = 0; i < boxes.length; i++) parts.push({ file: `${out}-part${i}`, size: await renderOne(boxes[i], `${out}-part${i}`) });
      const width = Math.max(...parts.map((p) => p.size.w));
      let y = 0;
      const images = parts.map((p) => {
        const img = `<image x="0" y="${y}" width="${p.size.w}" height="${p.size.h}" xlink:href="data:image/png;base64,${fs.readFileSync(`${p.file}.png`).toString('base64')}"/>`;
        y += p.size.h + 12;
        return img;
      });
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${y - 12}"><rect width="100%" height="100%" fill="#fff"/>${images.join('')}</svg>`;
      fs.writeFileSync(`${out}.svg`, svg);
      await run(rsvg, [`${out}.svg`, '-o', `${out}.tmp.png`]);
      fs.renameSync(`${out}.tmp.png`, `${out}.png`);
      fs.rmSync(`${out}.svg`, { force: true });
      for (const p of parts) fs.rmSync(`${p.file}.png`, { force: true });
      return `${out}.png`;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, job);
    return job;
  }

  /** A problem's picture (or its solution's) as base64 PNG, or null when it has none. */
  async function picture(it, side) {
    const boxes = side === 'solution' ? it.solution : it.question;
    if (!boxes.length) return null;
    const file = await renderBoxes(boxes);
    return fs.readFileSync(file).toString('base64');
  }

  return { available, getItem, courses, search, overview, picture, close: () => db?.close() };
}

module.exports = { createLibrary, withheld, KINDS };
