/**
 * PAN-6862: an isolated agent cannot write the shared quota ledger, so its `gh`
 * shim writes to its own cache directory and the reader reads that too. The
 * agent controls that file, so it is treated as untrusted input.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentCacheDir } from '../../../../src/lib/agent-isolation/paths.js';
import {
  aggregateLedger,
  appendLedgerEntry,
  getGitHubQuotaDir,
  ledgerFilePath,
  readLedgerWindow,
} from '../../../../src/lib/github-quota/ledger.js';
import { buildConversationShimLines, buildGitGuardLines } from '../../../../src/lib/launcher-git-guard.js';
import { revokeAgentMcpTokens } from '../../../../src/lib/mcp/agent-token.js';

const HOUR = 3_600_000;

let home: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-agent-ledger-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

function ledgerDir(id: string, kind: 'agent' | 'conversation' = 'agent'): string {
  return join(agentCacheDir(kind, id), 'github-quota');
}

function line(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    ts: new Date().toISOString(), pid: 7, kind: 'call', caller: 'agent', agent: 'agent-pan-1', pool: 'user',
    bucket: 'graphql', cost: 1, estimated: true, outcome: 'unknown', op: 'pr view', family: 'graphql', ...overrides,
  })}\n`;
}

function writeAgentLedger(id: string, text: string, kind: 'agent' | 'conversation' = 'agent'): string {
  const file = join(ledgerDir(id, kind), basename(ledgerFilePath(Date.now())));
  mkdirSync(ledgerDir(id, kind), { recursive: true });
  writeFileSync(file, text);
  return file;
}

describe('the gh shim of an isolated agent (PAN-6862)', () => {
  function install(lines: string[]): void {
    const bin = join(home, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, 'repo'), { recursive: true });
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'gh'), 0o755);
    execFileSync('bash', ['-ec', lines.join('\n')], {
      cwd: home,
      stdio: 'ignore',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    });
  }

  function gh(shim: string, ...args: string[]): void {
    const result = spawnSync('sh', [shim, ...args], { encoding: 'utf8', env: { ...process.env, OVERDECK_GH_METERED: '' } });
    expect(result).toMatchObject({ status: 0, stderr: '' });
  }

  it('writes to the shared ledger while it can, and to the private cache when it cannot', () => {
    install(buildGitGuardLines('agent-pan-1', join(home, 'repo')));
    const shim = join(home, 'agents', 'agent-pan-1', 'git-guard', 'gh');
    gh(shim, 'pr', 'view', '1');
    expect(readdirSync(getGitHubQuotaDir())).toHaveLength(1);
    expect(existsSync(ledgerDir('agent-pan-1'))).toBe(false);

    // A file where the directory belongs stands in for the sandbox's read-only mount.
    rmSync(getGitHubQuotaDir(), { recursive: true });
    writeFileSync(getGitHubQuotaDir(), '');
    gh(shim, 'run', 'list');
    expect(readLedgerWindow(Date.now() + 1_000)).toEqual([expect.objectContaining({
      kind: 'call', caller: 'agent', agent: 'agent-pan-1', pool: 'user', bucket: 'rest', cost: 1,
      estimated: true, outcome: 'unknown', op: 'run list', family: 'actions',
    })]);

    // With neither writable the call still runs.
    rmSync(ledgerDir('agent-pan-1'), { recursive: true });
    writeFileSync(ledgerDir('agent-pan-1'), '');
    gh(shim, 'run', 'list', '--limit', '1');
  });

  it("uses a conversation's cache directory, which is named after the conversation and not its session", () => {
    install(buildConversationShimLines('conv-lane-1', false, [], 'lane-1'));
    writeFileSync(getGitHubQuotaDir(), '');
    gh(join(home, 'conversations', 'conv-lane-1', 'git-guard', 'gh'), 'issue', 'view', '5');
    expect(readdirSync(ledgerDir('lane-1', 'conversation'))).toHaveLength(1);
    expect(readLedgerWindow(Date.now() + 1_000)).toEqual([expect.objectContaining({ agent: 'lane-1', op: 'issue view' })]);
  });
});

describe('reading agent ledger files as untrusted input (PAN-6862)', () => {
  it('counts shared and per-agent lines together', async () => {
    await appendLedgerEntry({ kind: 'call', caller: 'pr-sync', pool: 'user', bucket: 'graphql', cost: 3, estimated: false, outcome: 'ok' });
    writeAgentLedger('agent-pan-1', line() + line({ bucket: 'rest' }));
    writeAgentLedger('agent-pan-2', line());
    const aggregate = aggregateLedger(readLedgerWindow(Date.now() + 1_000));
    expect(aggregate.byCaller['pr-sync']?.graphql.points).toBe(3);
    expect(aggregate.byCaller.agent).toEqual({
      graphql: { points: 2, calls: 2 }, rest: { points: 1, calls: 1 }, estimated: true, unreachable: 0,
    });
  });

  it('takes nothing from a line but what the shim may report', () => {
    writeAgentLedger('agent-pan-1', line({
      caller: 'merge', agent: 'agent-pan-999', pool: 'app', cost: -5000, estimated: false, outcome: 'rate_limited',
      remaining: 0, limit: 1, status: 403, resource: 'core', retryAfterSec: 9999, pid: 'x',
      op: '\u001b[31mpr view', family: 'made-up', extra: 'x'.repeat(100),
    }));
    const [entry] = readLedgerWindow(Date.now() + 1_000);
    expect(entry).toEqual({
      ts: expect.any(String), pid: 0, kind: 'call', caller: 'agent', agent: 'agent-pan-1', pool: 'user',
      bucket: 'graphql', cost: 1, estimated: true, outcome: 'unknown',
    });
  });

  it('drops samples, which would change what Overdeck believes is left, and malformed lines', () => {
    writeAgentLedger('agent-pan-1', [
      line({ kind: 'sample', remaining: 0, limit: 5000, resetAt: new Date(Date.now() + HOUR).toISOString() }),
      line({ bucket: 'other' }), line({ ts: 'never' }), line({ ts: 5 }), 'null\n', '[]\n', 'not json\n', '{"kind":\n',
      line({ op: 'kept' }),
    ].join(''));
    const entries = readLedgerWindow(Date.now() + 1_000);
    expect(entries.map((entry) => entry.op)).toEqual(['kept']);
    expect(aggregateLedger(entries).samples).toEqual({});
  });

  it('never follows a symlink, waits on a pipe or reads past the size limit', () => {
    const name = basename(ledgerFilePath(Date.now()));
    const outside = join(home, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, name), line());

    mkdirSync(ledgerDir('agent-file-link'), { recursive: true });
    symlinkSync(join(outside, name), join(ledgerDir('agent-file-link'), name));
    mkdirSync(agentCacheDir('agent', 'agent-dir-link'), { recursive: true });
    symlinkSync(outside, ledgerDir('agent-dir-link'));
    mkdirSync(ledgerDir('agent-pipe'), { recursive: true });
    execFileSync('mkfifo', [join(ledgerDir('agent-pipe'), name)]);
    mkdirSync(join(ledgerDir('agent-dir'), name), { recursive: true });
    expect(readLedgerWindow(Date.now() + 1_000)).toEqual([]);

    writeAgentLedger('agent-big', line({ op: 'first' }) + `${' '.repeat(1024 * 1024)}\n` + line({ op: 'last' }));
    expect(readLedgerWindow(Date.now() + 1_000).map((entry) => entry.op)).toEqual(['first']);
  });
});

describe('one agent cannot hide the others (PAN-6862)', () => {
  it('keeps the shared ledger, its samples and other agents readable when a cache directory is unreadable', async () => {
    const resetAt = new Date(Date.now() + HOUR).toISOString();
    await appendLedgerEntry({
      kind: 'sample', caller: 'quota-sampler', pool: 'user', bucket: 'graphql', cost: 0, estimated: false, outcome: 'ok',
      remaining: 0, limit: 5000, resetAt,
    });
    writeAgentLedger('agent-locked', line());
    writeAgentLedger('agent-pan-2', line());
    const old = join(ledgerDir('agent-pan-2'), basename(ledgerFilePath(Date.now() - 5 * HOUR)));
    writeFileSync(old, line());
    chmodSync(agentCacheDir('agent', 'agent-locked'), 0o000);
    try {
      const entries = readLedgerWindow(Date.now() + 1_000);
      expect(aggregateLedger(entries).samples.user?.graphql).toMatchObject({ remaining: 0, resetAt });
      expect(entries.filter((entry) => entry.kind === 'call').map((entry) => entry.agent)).toEqual(['agent-pan-2']);
      const { pruneAllLedgers } = await import('../../../../src/lib/github-quota/ledger.js');
      await expect(pruneAllLedgers(Date.now())).resolves.toBeUndefined();
      expect(existsSync(old)).toBe(false);
    } finally {
      chmodSync(agentCacheDir('agent', 'agent-locked'), 0o755);
    }
  });
});

describe('the life of an agent ledger file (PAN-6862)', () => {
  it('does not count calls twice when the cache cannot be deleted', async () => {
    const owner = { kind: 'agent', id: 'agent-pan-1' } as const;
    writeAgentLedger(owner.id, line());
    const { foldAgentLedger } = await import('../../../../src/lib/github-quota/ledger.js');
    await expect(foldAgentLedger(owner, () => Promise.reject(new Error('EACCES')))).rejects.toThrow('EACCES');
    expect(readLedgerWindow(Date.now() + 1_000)).toHaveLength(1);
  });

  it('moves the last hour into the shared ledger when the agent stops and its cache is deleted', async () => {
    writeAgentLedger('agent-pan-1', line() + line({ kind: 'sample', remaining: 0, limit: 1 }) + line({ cost: 500, op: 'run list' }));
    await revokeAgentMcpTokens('agent-pan-1');
    expect(existsSync(agentCacheDir('agent', 'agent-pan-1'))).toBe(false);
    const entries = readLedgerWindow(Date.now() + 1_000);
    expect(entries.map((entry) => [entry.agent, entry.op, entry.cost])).toEqual([
      ['agent-pan-1', 'pr view', 1], ['agent-pan-1', 'run list', 1],
    ]);
  });

  it('prunes agent files with the shared ones at an hour rollover', async () => {
    const current = writeAgentLedger('agent-pan-1', line());
    const old = join(ledgerDir('agent-pan-1'), basename(ledgerFilePath(Date.now() - 5 * HOUR)));
    const other = join(ledgerDir('agent-pan-1'), 'notes.txt');
    writeFileSync(old, line());
    writeFileSync(other, '');
    const { pruneAllLedgers } = await import('../../../../src/lib/github-quota/ledger.js');
    await pruneAllLedgers(Date.now());
    expect([existsSync(current), existsSync(old), existsSync(other)]).toEqual([true, false, true]);
  });
});
