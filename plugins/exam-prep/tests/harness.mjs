// A stand-in for the host's backend context: records handlers, definitions and tool factories, and runs "workers" with
// scripted results (after the plugin's own validateResult and tools), so the whole flow can be tested without a model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const STREAM = 'BT /F1 14 Tf 10 150 Td (Task 1 answer: force equals mass times acceleration and so on and on) Tj ET';
/** Page 1 has a text layer, page 2 is blank. */
export const MINI_PDF = () =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 5 0 R/Resources<</Font<</F1 6 0 R>>>>>>endobj\n4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Resources<<>>>>endobj\n5 0 obj<</Length ${STREAM.length}>>stream\n${STREAM}\nendstream\nendobj\n6 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R/Size 7>>\n%%EOF\n`,
  );

export function makeCtx({ scripts = {}, models } = {}) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-prep-'));
  const handlers = new Map();
  const defs = new Map();
  const tasks = new Map();
  const log = [];
  let n = 0;
  const ac = new AbortController();
  const catalog = models ?? {
    models: [{ provider: 'mock', id: 'strong', input: ['text', 'image'], supportedLevels: [] }, { provider: 'mock', id: 'text', input: ['text'], supportedLevels: [] }],
    slots: { strong: { model: { provider: 'mock', id: 'strong' } }, cheap: { model: { provider: 'mock', id: 'text' } }, vision: { model: { provider: 'mock', id: 'strong' } } },
  };
  const ctx = {
    dataDirectory,
    signal: ac.signal,
    handle: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name); },
    inference: { catalog: async () => catalog },
    workers: {
      register: (def) => { defs.set(def.id, def); return () => defs.delete(def.id); },
      start(id, opts) {
        const def = defs.get(id);
        if (!def) throw new Error(`no worker ${id}`);
        const taskId = `task-${++n}`;
        const record = { id: taskId, status: 'running', definitionId: id, ...opts, activity: 'working', turns: 1 };
        tasks.set(taskId, record);
        record.done = (async () => {
          try {
            const wctx = { taskId, input: opts.input, signal: ac.signal };
            const tools = def.tools ? def.tools(wctx) : [];
            const result = await scripts[id]({ opts, def, tools, wctx, record });
            await def.validateResult?.(result, wctx);
            record.status = 'succeeded';
            record.result = result;
          } catch (error) {
            record.status = 'failed';
            record.error = { code: 'run_error', message: String(error.message) };
          }
        })();
        log.push({ id, opts });
        return { id: taskId, status: 'queued' };
      },
      get: (id) => tasks.get(id),
      wait: async (id) => {
        const t = tasks.get(id);
        await t.done;
        return t.status === 'succeeded' ? { id, status: 'succeeded', result: t.result } : { id, status: 'failed', error: t.error };
      },
    },
    registerInstructions: () => () => {},
    registerTools(contribution) { ctx.toolContributions.push(contribution); return () => {}; },
    toolContributions: [],
  };
  const backend = require('../src/backend.cjs');
  const cleanup = backend.activate(ctx);
  const call = async (name, input = {}) => {
    const h = handlers.get(name);
    if (!h) throw new Error(`no handler ${name}`);
    return JSON.parse(JSON.stringify(await h(input)));
  };
  /** Wait until a record's job is gone (or failed). */
  const settle = async (get, ms = 5000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await get();
      if (!v.job || v.job.error) return v;
      if (Date.now() > end) throw new Error('job did not finish');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { ctx, call, defs, tasks, log, dataDirectory, settle, stop: () => { ac.abort(); cleanup?.(); }, catalog };
}
