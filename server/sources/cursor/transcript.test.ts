import { describe, expect, it } from 'vitest';
import { parseCursorLine } from './transcript';

describe('Cursor transcript records', () => {
  it('redacts prompt, response, tool inputs and errors from observations', () => {
    const records = [
      { role: 'user', message: { content: [{ type: 'text', text: 'PRIVATE_PROMPT' }] } },
      { role: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Shell', input: { command: 'PRIVATE_COMMAND' } },
        { type: 'tool_use', name: 'Read', input: { path: 'PRIVATE_PATH' } },
        { type: 'tool_use', name: 'PRIVATE_DYNAMIC_NAME', input: { output: 'PRIVATE_OUTPUT' } },
        { type: 'text', text: 'PRIVATE_RESPONSE' },
      ] } },
      { type: 'turn_ended', status: 'error', error: { message: 'PRIVATE_ERROR' } },
      { type: 'turn_ended', status: 'success' },
    ];
    const parsed = records.flatMap((record) => parseCursorLine(JSON.stringify(record))?.events ?? []);
    expect(parsed.map((e) => [e.state, e.activity.kind])).toEqual([
      ['working', 'prompt'], ['working', 'run'], ['working', 'read'], ['working', 'other'],
      ['working', 'respond'], ['error', 'error'], ['success', 'done'],
    ]);
    expect(JSON.stringify(parsed)).not.toMatch(/PRIVATE|"input"|"command"|"output"/i);
  });

  it('ignores unknown, malformed and tool-result-only records and recognizes explicit cloud provenance', () => {
    for (const line of ['{', 'null', '[]', '{"type":"future"}', '{"type":"turn_ended","status":"unknown"}',
      '{"role":"user","message":{"content":[{"type":"tool_result","output":"private"}]}}']) {
      expect(parseCursorLine(line)).toBeUndefined();
    }
    expect(parseCursorLine('{"source":"cloud-agent","role":"assistant"}')).toEqual({ cloud: true, events: [] });
  });
});
