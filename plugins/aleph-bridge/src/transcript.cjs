'use strict';
// Reading a LearnHarness session record (ctx.learning.getSession): which tools were called with which result, and which
// library problems a session posed. Used by next-problem preparation (prepare.cjs).

/**
 * Every tool call by id, its result, and the send_to_user calls that failed (retry context, not something the learner
 * saw). A call counts as having happened only through its clean result.
 */
function callTable(messages) {
  const calls = new Map();
  const results = new Map();
  const failed = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === 'toolCall') calls.set(b.id, { id: b.id, name: b.name, args: b.arguments ?? {}, messageId: m.id });
      if (m.stopReason === 'error' || m.stopReason === 'aborted') for (const b of m.content) if (b?.type === 'toolCall' && b.name === 'send_to_user') failed.add(b.id);
    } else if (m.role === 'toolResult') {
      results.set(m.toolCallId, m);
      if (m.isError && m.toolName === 'send_to_user') failed.add(m.toolCallId);
    }
  }
  return { calls, results, failed };
}

const clientVisible = (result) => !!result && !result.isError;

/** The library problems a session posed, in order (also what next-problem preparation must not repeat). */
function posedLibraryIds(messages) {
  const { calls, results } = callTable(messages);
  const ids = [];
  for (const [id, call] of calls) {
    if (call.name !== 'library_problem' || !clientVisible(results.get(id))) continue;
    const lib = String(call.args?.payload?.libraryId ?? '');
    if (lib) ids.push(lib);
  }
  return ids;
}

module.exports = { callTable, posedLibraryIds };
