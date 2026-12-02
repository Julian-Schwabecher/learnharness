'use strict';
// The learner's Quercus (Canvas) hub, over MCP (Streamable HTTP): deadlines, announcements, grades, course documents,
// the class schedule. The plugin lists the hub's tools once (and again every 30 minutes) so the tutor's tool list can
// be built synchronously each turn, and passes the read-only ones through as quercus_<name>.
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

/** Not offered to the tutor: raw SQL, a sync that writes, links that leave the tailnet, and the mail inbox. */
const HIDDEN = new Set(['query_course_database', 'refresh_course_data', 'get_file_link', 'list_inbox']);
const LIST_EVERY_MS = 30 * 60_000;

/** A JSON Schema reduced to the keywords the host's tool validation is sure to accept. */
function plainSchema(schema) {
  const KEEP = ['type', 'description', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'default', 'minItems', 'maxItems'];
  const walk = (s) => {
    if (!s || typeof s !== 'object') return {};
    const out = {};
    for (const k of KEEP) if (s[k] !== undefined) out[k] = s[k];
    if (Array.isArray(out.type)) out.type = out.type.find((t) => t !== 'null') ?? 'string';
    if (!out.type && Array.isArray(s.anyOf)) {
      const first = s.anyOf.find((x) => x && x.type && x.type !== 'null');
      if (first) Object.assign(out, walk(first), s.description ? { description: s.description } : {});
    }
    if (s.items) out.items = walk(s.items);
    if (s.properties) {
      out.properties = {};
      for (const [k, v] of Object.entries(s.properties)) out.properties[k] = walk(v);
    }
    if (Array.isArray(s.required) && s.required.length) out.required = s.required.filter((r) => out.properties && r in out.properties);
    if (out.default === null) delete out.default;
    return out;
  };
  const root = walk(schema);
  root.type = 'object';
  root.properties = root.properties ?? {};
  return root;
}

function createHub({ url, log = () => {} }) {
  let tools = [];
  let listedAt = 0;
  let listing = null;
  let lastError = '';

  async function withClient(work, timeoutMs, signal) {
    const target = url();
    if (!target) throw new Error('No Quercus hub address is set (Settings → Community plugins → Aleph bridge).');
    const timeout = AbortSignal.timeout(timeoutMs);
    const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const client = new Client({ name: 'learnharness-aleph-bridge', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(target), {
      fetch: (u, init) => fetch(u, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, both]) : both }),
    });
    try {
      await client.connect(transport, { signal: both });
      return await work(client, both);
    } finally {
      await client.close().catch(() => {});
    }
  }

  /** Refresh the tool list in the background; callers read `listed()`. */
  function refresh(force = false) {
    if (listing) return listing;
    if (!force && Date.now() - listedAt < LIST_EVERY_MS && tools.length) return Promise.resolve(tools);
    listing = withClient(async (client) => (await client.listTools()).tools, 15_000)
      .then((list) => {
        tools = list.filter((t) => !HIDDEN.has(t.name)).map((t) => ({ name: t.name, description: String(t.description ?? ''), parameters: plainSchema(t.inputSchema) }));
        listedAt = Date.now();
        lastError = '';
        return tools;
      })
      .catch((err) => {
        lastError = String(err?.message ?? err);
        log(`Quercus hub tool list failed: ${lastError}`);
        listedAt = Date.now() - LIST_EVERY_MS + 60_000; // try again in a minute
        return tools;
      })
      .finally(() => {
        listing = null;
      });
    return listing;
  }

  /** One hub tool as text (and any images it returns); throws when the hub fails or times out. */
  async function call(name, args, { timeoutMs = 25_000, signal } = {}) {
    return withClient(
      async (client, both) => {
        const r = await client.callTool({ name, arguments: args ?? {} }, undefined, { signal: both, timeout: timeoutMs });
        const content = Array.isArray(r.content) ? r.content : [];
        if (r.isError) throw new Error(content.map((c) => c.text ?? '').join(' ').slice(0, 400) || 'the hub returned an error');
        return {
          text: content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'),
          images: content.filter((c) => c.type === 'image' && c.data).map((c) => ({ data: c.data, mimeType: c.mimeType || 'image/png' })),
        };
      },
      timeoutMs,
      signal,
    );
  }

  return { refresh, call, listed: () => tools, status: () => ({ tools: tools.length, listedAt, lastError }) };
}

/** The hub's deadline list cut to one course's lines (headings kept when a line under them is kept). */
function deadlinesFor(text, course) {
  if (!course) return text;
  const c = String(course).toUpperCase();
  const out = [];
  let heading = null;
  for (const line of String(text).split('\n')) {
    if (/^#{1,3} /.test(line)) {
      heading = line;
      if (/^# /.test(line)) out.push(line);
      continue;
    }
    if (line.startsWith('- ') && line.includes(` · ${c} · `)) {
      if (heading && !out.includes(heading)) out.push('', heading);
      out.push(line);
    } else if (!line.startsWith('- ') && line.trim() && out.length <= 2) out.push(line);
  }
  return out.join('\n').trim();
}

module.exports = { createHub, deadlinesFor, plainSchema, HIDDEN };
