// Reading a session record: tool calls with their results, and the library problems a session posed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { callTable, posedLibraryIds } = require('../src/transcript.cjs');

const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const asst = (...content) => ({ id: `m_${content[0]?.id ?? 'x'}`, role: 'assistant', content, stopReason: 'toolUse' });
const res = (id, toolName, details = null, extra = {}) => ({ role: 'toolResult', toolCallId: id, toolName, content: [], details, isError: false, ...extra });

describe('transcript', () => {
  it('lists the library problems posed, only clean poses', () => {
    const a = { statement: 'S', mode: 'recall', modelSolution: 'M' };
    const rec = [
      asst(call('p0', 'library_problem', { ...a, payload: { libraryId: 'a' } })),
      res('p0', 'library_problem', null, { isError: true }),
      asst(call('p1', 'library_problem', { ...a, payload: { libraryId: 'b' } })),
      res('p1', 'library_problem'),
      asst(call('p2', 'library_problem', { ...a, payload: { libraryId: 'c' } })),
    ];
    assert.deepEqual(posedLibraryIds(rec), ['b'], 'an error or a missing result is not a pose');
  });

  it('marks send_to_user calls that failed', () => {
    const rec = [
      { id: 'm1', role: 'assistant', content: [call('s1', 'send_to_user', { text: 'x' })], stopReason: 'error' },
      asst(call('s2', 'send_to_user', { text: 'y' })),
      res('s2', 'send_to_user', null, { isError: true }),
      asst(call('s3', 'send_to_user', { text: 'z' })),
      res('s3', 'send_to_user'),
    ];
    const { calls, results, failed } = callTable(rec);
    assert.equal(calls.size, 3);
    assert.equal(results.size, 2);
    assert.deepEqual([...failed].sort(), ['s1', 's2']);
  });
});
