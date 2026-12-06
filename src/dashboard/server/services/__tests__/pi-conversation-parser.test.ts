import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isPiSessionFile, parsePiConversationMessages } from '../pi-conversation-parser.js';
import { parsePrimeAgentConversationMessages } from '../prime-agent-conversation-parser.js';

describe('isPiSessionFile (PAN-1908)', () => {
  const ROOT = '/home/u/.overdeck/agents/agent-pan-1908';

  it('matches a conversation transcript in the sessions/ subdir', () => {
    expect(isPiSessionFile(`${ROOT}/sessions/2026-06-15T01-00-00-000Z_abc.jsonl`)).toBe(true);
  });

  it('matches a work-agent transcript written at the agent-dir ROOT', () => {
    // The regression: work agents write `<iso-ts>_<id>.jsonl` directly under
    // agents/<id>/, so it must be recognized as a pi file (not parsed with the
    // claude-code parser, which produced an empty "How can I help you?" panel).
    expect(isPiSessionFile(`${ROOT}/2026-06-15T06-43-53-944Z_019eca05-bbd8.jsonl`)).toBe(true);
  });

  it('does NOT match sibling non-transcript JSONLs at the root', () => {
    expect(isPiSessionFile(`${ROOT}/cost-events.jsonl`)).toBe(false);
    expect(isPiSessionFile(`${ROOT}/activity.jsonl`)).toBe(false);
  });

  it('does NOT match a claude-code project transcript', () => {
    expect(isPiSessionFile('/home/u/.claude/projects/-home-u-proj/9d08794c-3973.jsonl')).toBe(false);
  });
});

describe('parsePiConversationMessages — tool-call join', () => {
  const fixture = join(__dirname, 'pi-conversation-parser.fixture.jsonl');

  it('joins toolCall name + arguments into the toolResult work-log entry', async () => {
    const result = await parsePiConversationMessages(fixture);

    // bash call → entry carries the tool name and structured arguments
    const bash = result.workLog.find((e) => e.toolTitle === 'bash');
    expect(bash).toBeDefined();
    expect(bash!.tone).toBe('tool');
    expect(bash!.toolInput).toEqual({ command: 'ls src' });
    expect(bash!.result).toBe('file-a.ts\nfile-b.ts');
    // collapsed-row summary comes from the bash case (first command line)
    expect(bash!.detail).toBe('ls src');
    // label is the tool name, not the generic 'Tool result'
    expect(bash!.label).toBe('bash');
  });

  it('marks failed tool results with the error tone', async () => {
    const result = await parsePiConversationMessages(fixture);
    const edit = result.workLog.find((e) => e.toolTitle === 'edit');
    expect(edit).toBeDefined();
    expect(edit!.tone).toBe('error');
    expect(edit!.toolInput).toMatchObject({ path: '/repo/src/file-a.ts' });
    expect(edit!.result).toBe('oldText not found');
  });

  it('flushes orphaned toolCall blocks that never received a result', async () => {
    const result = await parsePiConversationMessages(fixture);
    const orphan = result.workLog.find((e) => e.id === 'tool-call-call_orphan');
    expect(orphan).toBeDefined();
    expect(orphan!.toolTitle).toBe('read');
    expect(orphan!.toolInput).toEqual({ path: '/repo/src/file-b.ts' });
    expect(orphan!.result).toBeUndefined();
  });

  it('still emits user/assistant messages and skips pure-toolCall empty text', async () => {
    const result = await parsePiConversationMessages(fixture);
    const roles = result.messages.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'assistant', 'assistant']);
    expect(result.messages.map((m) => m.text)).toContain('reading the dir');
  });
});

/** PAN-5211: pi and prime-agent tool results are stored bounded. */
describe('parsePiConversationMessages — bounded tool results', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pi-bounds-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const MARKER = /\n\n… \[[\d,]+ characters omitted\] …\n\n/;

  async function writeTranscript(): Promise<string> {
    const file = join(dir, 'session.jsonl');
    const lines = [
      { type: 'session', id: 'sess-1', timestamp: '2026-11-13T00:00:00.000Z' },
      { type: 'message', id: 'msg-asst-1', timestamp: '2026-11-13T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_big', name: 'bash', arguments: { command: 'cat big' } }] } },
      { type: 'message', id: 'msg-tool-1', timestamp: '2026-11-13T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'call_big', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'w'.repeat(100_000) }] } },
    ];
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  }

  it('cuts a 100,000-character pi result to the stored cap plus the marker', async () => {
    const result = await parsePiConversationMessages(await writeTranscript());
    const stored = result.workLog.find((e) => e.toolTitle === 'bash')?.result ?? '';
    expect(stored).toMatch(MARKER);
    expect(stored.replace(MARKER, '').length).toBeLessThanOrEqual(65_536);
  });

  it('cuts the same result in the prime-agent dialect', async () => {
    const result = await parsePrimeAgentConversationMessages(await writeTranscript());
    const stored = result.workLog.find((e) => e.toolTitle === 'bash')?.result ?? '';
    expect(stored).toMatch(MARKER);
    expect(stored.replace(MARKER, '').length).toBeLessThanOrEqual(65_536);
  });
});

describe('parsePiConversationMessages — skill blocks (PAN-5690)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pi-skill-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const SKILL_BLOCK =
    '<skill name="review" location="/x/SKILL.md">\nReferences are relative to /x.\n\nBody\n</skill>\n\ncheck the diff';

  async function writeTranscript(role: 'user' | 'assistant', text: string): Promise<string> {
    const file = join(dir, 'session.jsonl');
    const lines = [
      { type: 'session', id: 'sess-1', timestamp: '2026-11-13T00:00:00.000Z' },
      { type: 'message', id: 'msg-1', timestamp: '2026-11-13T00:00:01.000Z', message: { role, content: [{ type: 'text', text }] } },
    ];
    await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  }

  it('renders a user skill block as the typed /skill:name command', async () => {
    const result = await parsePiConversationMessages(await writeTranscript('user', SKILL_BLOCK));
    const user = result.messages.find((m) => m.role === 'user');
    expect(user?.text).toBe('/skill:review check the diff');
  });

  it('leaves an assistant message with the same text unchanged', async () => {
    const result = await parsePiConversationMessages(await writeTranscript('assistant', SKILL_BLOCK));
    const assistant = result.messages.find((m) => m.role === 'assistant');
    expect(assistant?.text).toBe(SKILL_BLOCK);
  });

  it('leaves a plain user message unchanged', async () => {
    const result = await parsePiConversationMessages(await writeTranscript('user', 'just a regular message'));
    const user = result.messages.find((m) => m.role === 'user');
    expect(user?.text).toBe('just a regular message');
  });
});
