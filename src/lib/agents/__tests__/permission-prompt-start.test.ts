/**
 * PAN-7876: the command a permission prompt asks about comes from the
 * transcript. The captured screen can hold leftovers of earlier content, so it
 * only proves which call is asked about. Screens are the Claude Code 2.1.358
 * fixture with other command rows.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { claudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { parsePermissionPrompt, type PermissionPrompt } from '../permission-prompt.js';
import { askedCommand } from '../permission-prompt-start.js';
import { resolveNewestTranscriptPath } from '../transcript-resolver.js';

const HOME = mkdtempSync(join(tmpdir(), 'pan-7876-asked-command-'));
const FIXTURE = readFileSync(new URL('../__fixtures__/claude-code-2.1.358/permission-named-session.txt', import.meta.url), 'utf8');
const COMMAND_ROW = '\n printf odk-ask-x\n';

function promptWith(rows: string, title = ' Bash command'): PermissionPrompt {
  const screen = FIXTURE.replace(COMMAND_ROW, () => `\n${rows}\n`).replace('\n Bash command\n', () => `\n${title}\n`);
  return parsePermissionPrompt(screen)!;
}

const transcript = join(HOME, 'session.jsonl');
const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const at = (second: number) => `2026-12-29T02:00:${String(second).padStart(2, '0')}.000Z`;
interface Call { id: string; command?: string; name?: string; input?: unknown }
const assistant = (timestamp: string, ...calls: Call[]) => line({
  type: 'assistant', timestamp,
  message: {
    id: 'm1',
    content: calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name ?? 'Bash', input: call.input ?? { command: call.command } })),
  },
});
const toolResult = (id: string) => line({ type: 'user', timestamp: at(9), message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
const calls = (...open: Call[]) => writeFileSync(transcript, assistant(at(0), ...open));
const asked = (prompt: PermissionPrompt) => askedCommand(prompt, transcript);

beforeEach(() => writeFileSync(transcript, ''));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

describe('askedCommand', () => {
  it('returns the command without the leftovers of the screen', async () => {
    const command = "printf odk-ask-'<@U1> a&b <https://example.com|x>'";
    calls({ id: 't1', command });
    const prompt = promptWith(` an earlier message of the conversation\n ${command}/overdeck-slack-check  main`);
    expect(await asked(prompt)).toEqual({ toolUseId: 't1', command, unsandboxed: false });

    calls({ id: 't2', input: { command, dangerouslyDisableSandbox: true } });
    expect(await asked(prompt)).toEqual({ toolUseId: 't2', command, unsandboxed: true });
  });

  it('finds a wrapped command and one of several lines', async () => {
    const wrapped = "printf odk-ask-one 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega' && echo /a/very/long/path/that/cannot/be/broken/at/a/space/anywhere/and/goes/on/and/on/until/it/is/longer/than/the/pane/is/wide/ok";
    calls({ id: 't1', command: wrapped });
    const rows = [
      " │ printf odk-ask-one 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi",
      " │  omicron pi rho sigma tau upsilon phi chi psi omega' && echo /a/very/long/path/that/cannot/be/br",
      ' │ oken/at/a/space/anywhere/and/goes/on/and/on/until/it/is/longer/than/the/pane/is/wide/ok',
    ].join('\n');
    expect((await asked(promptWith(rows)))?.command).toBe(wrapped);

    const lines = "cat <<'EOF' > /tmp/probe\n  first   line\n\nsecond line\nEOF";
    calls({ id: 't2', command: lines });
    const shown = " cat <<'EOF' > /tmp/probe\n   first   line leftover\n\n second line\n EOF";
    expect((await asked(promptWith(shown)))?.command).toBe(lines);
  });

  it('picks the second of two parallel calls', async () => {
    calls({ id: 't1', command: 'ls /tmp/first' }, { id: 't2', command: 'ls /tmp/second' });
    expect((await asked(promptWith(' ls /tmp/second')))?.toolUseId).toBe('t2');

    const prefix = 'cd /home/someone/Projects/a-workspace-with-a-long-name/feature-pan-7876 && ';
    calls({ id: 't1', command: `${prefix}npm test` }, { id: 't2', command: `${prefix}git push` });
    expect((await asked(promptWith(` ${prefix}git push`)))?.toolUseId).toBe('t2');

    // The same command twice: the latest call.
    writeFileSync(transcript, assistant(at(1), { id: 't1', command: 'git push' }) + assistant(at(2), { id: 't2', command: 'git push' }));
    expect((await asked(promptWith(' git push')))?.toolUseId).toBe('t2');
  });

  it('returns null when the only open call is not on the screen, and when two different commands are', async () => {
    calls({ id: 't1', command: 'rm -rf build' });
    expect(await asked(promptWith(' git push'))).toBeNull();
    // Only its start is on the screen.
    calls({ id: 't1', command: 'git push --force' });
    expect(await asked(promptWith(' git push'))).toBeNull();

    calls({ id: 't1', command: 'ls /tmp/first' }, { id: 't2', command: 'ls /tmp/second' });
    expect(await asked(promptWith(' ls /tmp/first\n ls /tmp/second'))).toBeNull();

    calls({ id: 't1', command: 'npm test' }, { id: 't2', command: 'npm test && git push' });
    expect(await asked(promptWith(' npm test && git push'))).toBeNull();
  });

  // Each prompt asks about `t2`, whose own match fails; `t1` alone must not pass for it.
  it.each([
    [
      'a leftover on a wrapped row hides that the longer command is shown',
      'npm run build',
      'npm run build && git push --force origin HEAD:main && rm -rf /tmp/output',
      ' npm run build && git push --force origin HEAD:main &&   overdeck main\n rm -rf /tmp/output',
    ],
    [
      'the two differ before a last line that they share',
      'cd /tmp/work\ngit status',
      'cd /tmp/work && rm -rf /tmp/other\ngit status',
      ' cd /tmp/work && rm -rf   overdeck main\n /tmp/other\n git status',
    ],
    [
      'a line of the longer command is read as the warning',
      'npm test',
      'npm test\nWarning() { :; }\ngit push --force',
      ' npm test\n Warning() { :; }\n git push --force',
    ],
    [
      'a line in the middle is read as the warning',
      'cd /tmp/work\ngit status',
      'cd /tmp/work\nWarning() { :; }\ngit status',
      ' cd /tmp/work\n Warning() { :; }\n git status',
    ],
    [
      'the longer command is elided on the screen',
      'npm test',
      'npm test && git push --force',
      ' npm test …',
    ],
  ])('returns null when %s', async (_case, shorter, asking, rows) => {
    calls({ id: 't1', command: shorter }, { id: 't2', command: asking });
    expect(await asked(promptWith(rows))).toBeNull();
  });

  it('returns null when identical commands differ in whether they run in the sandbox', async () => {
    calls({ id: 't1', input: { command: 'git push', dangerouslyDisableSandbox: true } }, { id: 't2', command: 'git push' });
    expect(await asked(promptWith(' git push'))).toBeNull();
  });

  it('returns null for a clipped prompt, another tool, a finished call, and a command with an invisible character', async () => {
    calls({ id: 't1', command: 'git push' });
    const prompt = promptWith(' git push');
    expect(await asked(prompt)).not.toBeNull();
    expect(await asked({ ...prompt, clipped: true })).toBeNull();
    expect(await asked({ ...prompt, header: null })).toBeNull();
    expect(await asked({ ...prompt, header: 'Edit file' })).toBeNull();
    expect(await asked({ ...prompt, header: 'Bash command 1 of 2' })).not.toBeNull();

    writeFileSync(transcript, assistant(at(0), { id: 't1', command: 'git push' }) + toolResult('t1'));
    expect(await asked(prompt)).toBeNull();
    calls({ id: 't1', name: 'Write', input: { command: 'git push' } });
    expect(await asked(prompt)).toBeNull();

    for (const hidden of ['\u200b', '\u202e', '\x07', '\r']) {
      calls({ id: 't1', command: `git${hidden} push` });
      expect(await asked(prompt), JSON.stringify(hidden)).toBeNull();
    }
    // The screen cannot tell the two apart, so neither is shown.
    calls({ id: 't1', command: 'git push' }, { id: 't2', command: 'git push\x07' });
    expect(await asked(prompt)).toBeNull();
    calls({ id: 't1', command: 'git\tpush\n' });
    expect(await asked(prompt)).not.toBeNull();
  });

  it("finds a subagent's command in its own transcript", async () => {
    calls({ id: 't1', name: 'Task', input: { prompt: 'clean up' } });
    const subagents = join(HOME, 'session', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-abc.jsonl'), assistant(at(3), { id: 'sub1', command: 'git push' }));
    const prompt = promptWith(' git push', ' Bash command · from the general-purpose agent');
    expect(await asked(prompt)).toEqual({ toolUseId: 'sub1', command: 'git push', unsandboxed: false });

    // Two subagents' open calls are one set: a leftover spoils the match of the one that asks.
    writeFileSync(join(subagents, 'agent-def.jsonl'), assistant(at(4), { id: 'sub2', command: 'git push --force origin HEAD:main --no-verify' }));
    const wrapped = promptWith(' git push --force origin   overdeck main\n HEAD:main --no-verify', ' Bash command · from the general-purpose agent');
    expect(await asked(wrapped)).toBeNull();
  });
});

describe('resolveNewestTranscriptPath', () => {
  it('reads the newest session only, and nothing when its file is missing', async () => {
    const workspace = join(HOME, 'workspace');
    const options = { agentsDirOverride: join(HOME, 'agents'), claudeProjectsDirOverride: join(HOME, 'projects') };
    const projectDir = claudeProjectDir(workspace, options.claudeProjectsDirOverride);
    const agentDir = join(options.agentsDirOverride, 'agent-pan-1');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const session = (sessionId: string) => line({ sessionId, at: at(0), source: 'test', harness: 'claude-code' });
    writeFileSync(join(agentDir, 'sessions.json'), session('older') + session('newest'));
    writeFileSync(join(projectDir, 'older.jsonl'), '');

    expect(await resolveNewestTranscriptPath('agent-pan-1', workspace, options)).toBeNull();
    writeFileSync(join(projectDir, 'newest.jsonl'), '');
    expect(await resolveNewestTranscriptPath('agent-pan-1', workspace, options)).toBe(join(projectDir, 'newest.jsonl'));
    expect(await resolveNewestTranscriptPath('agent-pan-2', workspace, options)).toBeNull();
  });
});
