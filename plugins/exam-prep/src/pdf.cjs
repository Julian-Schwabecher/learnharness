'use strict';
// Solved-paper intake: a PDF (for example exported from GoodNotes) is split into page images with poppler (`pdftoppm`,
// `pdftotext`, `pdfinfo`), each page gets a coarse class, and a page is linked to the task(s) it answers.
//
// The classes mirror lukemxlr/learnharness src/server/pdf-page-inspector.ts (AGPL-3.0-only): text, scanned_image,
// annotated_handwriting, empty, unreadable. Difference: the fork reads the PDF's operator list with pdfjs (ink strokes,
// annotations, images); poppler cannot, so this inspector only separates blank pages (almost no ink in a low-resolution
// render) from pages with a text layer and from pages without one, and never claims "annotated_handwriting". The grader
// looks at every non-blank page anyway, and a page it cannot read is flagged for review rather than guessed.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_PDF_PAGES = 60;
const DPI = 110;

function run(bin, args, { timeout = 90_000, maxBuffer = 16 * 1024 * 1024, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer, encoding }, (err, stdout, stderr) => (err ? reject(new Error(`${path.basename(bin)}: ${String(stderr || err.message).trim().split('\n')[0]}`)) : resolve(stdout)));
  });
}

async function available() {
  try {
    await run('pdfinfo', ['-v'], { timeout: 5000 });
    await run('pdftoppm', ['-v'], { timeout: 5000 });
    return true;
  } catch (error) {
    // poppler prints its version on stderr and exits 0 or 99 depending on the build; only a missing binary is "not available"
    return !(error && /ENOENT|not found/i.test(String(error.message)));
  }
}

async function pageCount(file) {
  const out = await run('pdfinfo', [file], { timeout: 20_000 });
  const m = /^Pages:\s+(\d+)/m.exec(out);
  if (!m) throw new Error('Could not read the number of pages.');
  return Number(m[1]);
}

/** Fraction of pixels darker than a light grey in a small render: ~0 means a blank page. */
function inkFraction(pgm) {
  let i = 0;
  const tok = () => {
    while (i < pgm.length && /\s/.test(String.fromCharCode(pgm[i]))) i++;
    const start = i;
    while (i < pgm.length && !/\s/.test(String.fromCharCode(pgm[i]))) i++;
    return pgm.subarray(start, i).toString('latin1');
  };
  if (tok() !== 'P5') return null;
  const w = Number(tok());
  const h = Number(tok());
  tok(); // maxval
  i++; // single whitespace byte before the raster
  const data = pgm.subarray(i, i + w * h);
  if (!w || !h || data.length < w * h) return null;
  let dark = 0;
  for (const b of data) if (b < 200) dark++;
  return dark / (w * h);
}

async function renderInk(file, page, dir) {
  const root = path.join(dir, `ink-${page}`);
  await run('pdftoppm', ['-gray', '-r', '30', '-f', String(page), '-l', String(page), '-singlefile', file, root], { timeout: 30_000 });
  const pgm = path.join(`${root}.pgm`);
  try {
    return inkFraction(fs.readFileSync(pgm));
  } finally {
    fs.rmSync(pgm, { force: true });
  }
}

function classify({ textLength, ink, failed }) {
  if (failed) return 'unreadable';
  if (ink !== null && ink < 0.0015) return 'empty';
  return textLength >= 40 ? 'text' : 'scanned_image';
}

/**
 * Split a PDF into page PNGs in `outDir` (`page-<n>.png`) and classify each page. Never throws for a bad page: that page is
 * "unreadable". Throws when the file is not a readable PDF at all.
 */
async function inspectPdf(file, outDir, { maxPages = MAX_PDF_PAGES, start = 1 } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const total = await pageCount(file);
  const warnings = [];
  const count = Math.min(total, maxPages);
  if (total > maxPages) warnings.push(`This PDF has ${total} pages; only the first ${maxPages} were read.`);
  const pages = [];
  for (let p = 1; p <= count; p++) {
    let textLength = 0;
    let text = '';
    let ink = null;
    let failed = false;
    try {
      text = await run('pdftotext', ['-f', String(p), '-l', String(p), file, '-'], { timeout: 30_000 });
      textLength = text.replace(/\s+/g, '').length;
    } catch {
      textLength = 0;
    }
    try {
      await run('pdftoppm', ['-png', '-r', String(DPI), '-f', String(p), '-l', String(p), '-singlefile', file, path.join(outDir, `page-${start + p - 1}`)], { timeout: 60_000 });
      ink = await renderInk(file, p, outDir).catch(() => null);
    } catch {
      failed = true;
    }
    pages.push({ page: start + p - 1, filePage: p, classification: classify({ textLength, ink, failed }), textLength, text: text.slice(0, 4000), ...(ink !== null ? { ink: Math.round(ink * 10000) / 10000 } : {}) });
  }
  return { pageCount: total, pages, warnings };
}

/**
 * Link pages to tasks the way the fork does: a "Task N" (or Aufgabe / Question / Problem N) in a page's text layer links that
 * page to task N (`text_match`); a page without a match goes to the task its position suggests (`auto_order`); a blank page
 * stays unlinked until the learner links it or confirms it blank. The learner can change every link (`manual`).
 */
function mapPagesToTasks(tasks, pages) {
  const total = Math.max(1, pages.length);
  return pages.map((p, idx) => {
    const text = p.text ?? '';
    const taskIds = [];
    for (const task of tasks) {
      if (new RegExp(`\\b(Task|Aufgabe|Question|Problem)\\s*${task.number}\\b`, 'i').test(text)) taskIds.push(task.id);
    }
    let matchSource = taskIds.length ? 'text_match' : undefined;
    if (!taskIds.length && tasks.length && p.classification !== 'empty') {
      taskIds.push(tasks[Math.min(tasks.length - 1, Math.floor((idx * tasks.length) / total))].id);
      matchSource = 'auto_order';
    }
    return { page: p.page, ...(p.file ? { file: p.file } : {}), taskIds, classification: p.classification, ...(matchSource ? { matchSource } : {}) };
  });
}

module.exports = { MAX_PDF_PAGES, available, pageCount, inspectPdf, mapPagesToTasks, inkFraction, classify };
