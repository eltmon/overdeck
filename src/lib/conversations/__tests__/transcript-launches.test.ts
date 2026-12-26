import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { launchesInTranscriptLine, readTranscriptLaunches } from '../transcript-launches.js';

function toolUse(name: string, input: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] },
  });
}
const bash = (command: string) => toolUse('Bash', { command });

describe('launchesInTranscriptLine', () => {
  it.each([
    ['pan start PAN-12', ['PAN-12']],
    ['cd x && pan start --plan auto pan-13', ['PAN-13']],
    ['FOO=1 pan start MIN-4', ['MIN-4']],
    ['pan handoff self "focus" --issue PAN-14', ['PAN-14']],
    ['pan handoff --issue=PAN-15 self', ['PAN-15']],
    ['echo $(pan start PAN-17)', ['PAN-17']],
    ['pan start PAN-18; pan start PAN-19', ['PAN-18', 'PAN-19']],
  ])('finds the launch in the Bash command %s', (command, expected) => {
    expect(launchesInTranscriptLine(bash(command))).toEqual(expected);
  });

  it('finds an MCP start_issue call', () => {
    expect(launchesInTranscriptLine(toolUse('mcp__overdeck__start_issue', { issueId: 'PAN-16' }))).toEqual(['PAN-16']);
  });

  it('ignores a launch quoted inside another command', () => {
    expect(launchesInTranscriptLine(bash('pan tell x "run pan start PAN-2"'))).toEqual([]);
  });

  it('ignores a user record mentioning pan start', () => {
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content: 'please pan start PAN-3' } });
    expect(launchesInTranscriptLine(line)).toEqual([]);
  });

  it('ignores a tool result mentioning pan start', () => {
    const line = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ran pan start PAN-3' }] },
    });
    expect(launchesInTranscriptLine(line)).toEqual([]);
  });

  it('ignores a malformed line', () => {
    expect(launchesInTranscriptLine('{"type":"assistant", pan start PAN-3')).toEqual([]);
  });

  it('ignores a handoff without an issue and a start without an issue id', () => {
    expect(launchesInTranscriptLine(bash('pan handoff self "focus"'))).toEqual([]);
    expect(launchesInTranscriptLine(bash('pan start --help'))).toEqual([]);
  });
});

describe('readTranscriptLaunches', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-transcript-launches-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('returns each launched id once, in first-seen order', async () => {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, [
      bash('pan start PAN-21'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      bash('pan start pan-20'),
      bash('pan start PAN-21'),
      '',
    ].join('\n'));

    await expect(readTranscriptLaunches(file)).resolves.toEqual(['PAN-21', 'PAN-20']);
  });

  it('returns an empty list for a missing file', async () => {
    await expect(readTranscriptLaunches(join(dir, 'missing.jsonl'))).resolves.toEqual([]);
  });
});
