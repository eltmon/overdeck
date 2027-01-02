/**
 * PAN-8540: what a failed first-hour spec keeps. The homes are made up, and hold the files that must not be copied.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeFailureRecord } from '../../../../src/dashboard/frontend/tests/fixtures/failure-record';

let root: string;
let home: string;
let personHome: string;
let folder: string;

function file(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'failure-record-'));
  home = join(root, 'od');
  personHome = join(root, 'home');
  folder = join(root, 'record');
  file(join(home, 'internal-token'), 'secret-internal\n');
  file(join(home, 'agents/conv-a/pty-token'), 'secret-pty');
  file(join(home, 'agents/conv-a/pending-events.jsonl'), '{"activity":"idle"}\n');
  file(join(home, 'agents/conv-a/codex-home/auth.json'), 'secret-codex');
  file(join(home, 'logs/hooks.log'), 'stop-hook: invoked\n');
  file(join(personHome, '.claude/.credentials.json'), 'secret-claude');
  file(join(personHome, '.claude/projects/-a-game/1111.jsonl'), '{"type":"user"}\n');
  file(join(personHome, '.codex/auth.json'), 'secret-codex');
  file(join(personHome, '.codex/sessions/2027/01/02/rollout-1.jsonl'), '{"type":"session_meta"}\n');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const TRANSCRIPTS = [
  'agents_conv-a_pending-events.jsonl',
  'claude_projects_-a-game_1111.jsonl',
  'codex_sessions_2027_01_02_rollout-1.jsonl',
];

const kept = (): string[] => readdirSync(folder).sort();
const text = (name: string): string => readFileSync(join(folder, name), 'utf8');

describe('writeFailureRecord', () => {
  it('writes the transcripts and the logs, and no token or sign-in file', async () => {
    const lines = Array.from({ length: 500 }, (_, index) => `line ${index}`);

    await writeFailureRecord(folder, { home, personHome, output: () => lines.join('\n') });

    expect(kept()).toEqual([...TRANSCRIPTS, 'hooks.log', 'server.log'].sort());
    expect(text('server.log').split('\n')).toEqual(lines.slice(-400));
    expect(text('agents_conv-a_pending-events.jsonl')).toBe('{"activity":"idle"}\n');
    for (const name of kept()) expect(text(name)).not.toContain('secret');
  });

  it('keeps the last 200 KB of a long transcript', async () => {
    file(join(personHome, '.claude/projects/-a-game/1111.jsonl'), `${'a'.repeat(300 * 1024)}the end`);

    await writeFailureRecord(folder, { home, personHome });

    const content = text('claude_projects_-a-game_1111.jsonl');
    expect(content).toHaveLength(200 * 1024);
    expect(content.endsWith('the end')).toBe(true);
  });

  it('writes for each conversation the answer of its result route and its runtime snapshot', async () => {
    const tokens: unknown[] = [];
    const server = createServer((request, response) => {
      tokens.push(request.headers['x-overdeck-internal-token']);
      const answers: Record<string, unknown> = {
        '/api/conversations': [{ name: 'a game', tmuxSession: 'conv-a' }],
        '/api/conversations/a%20game/result': { ended: false },
        '/api/agents/conv-a/runtime': { activity: 'working' },
      };
      response.end(JSON.stringify(answers[request.url!] ?? null));
    });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      await writeFailureRecord(folder, { baseUrl, home, personHome });

      expect(JSON.parse(text('turns.json'))).toEqual([{
        name: 'a game',
        tmuxSession: 'conv-a',
        result: { status: 200, body: { ended: false } },
        runtime: { status: 200, body: { activity: 'working' } },
      }]);
      expect(tokens).toEqual(['secret-internal', 'secret-internal', 'secret-internal']);
      expect(text('turns.json')).not.toContain('secret');
    } finally {
      server.close();
    }
  });

  it('still writes the log and the transcripts when the dashboard does not answer', async () => {
    const asked = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    }));
    vi.stubGlobal('fetch', asked);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const written = writeFailureRecord(folder, { baseUrl: 'http://127.0.0.1:1', home, personHome, output: () => 'up' });
    await vi.advanceTimersByTimeAsync(5_000);
    await written;

    expect(asked).toHaveBeenCalledOnce();
    expect(kept()).toEqual([...TRANSCRIPTS, 'hooks.log', 'server.log', 'turns.json'].sort());
    expect(JSON.parse(text('turns.json'))).toEqual({ error: 'Error: no answer in 5000 ms' });
  });

  it('goes on when there are no homes to read', async () => {
    await expect(writeFailureRecord(folder, { home: join(root, 'gone'), personHome: join(root, 'gone-too') })).resolves.toBeUndefined();

    expect(existsSync(folder)).toBe(true);
    expect(kept()).toEqual([]);
  });
});
