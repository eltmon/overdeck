/**
 * Tests for the assembly-agent conflict resolution hook (PAN-1737).
 * All I/O faked; the timebox path uses fake timers per the fake-timers rule.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  buildConflictAgentHook,
  buildConflictResolutionPrompt,
  DEFAULT_CONFLICT_TIMEOUT_MS,
  type ConflictAgentDeps,
} from '../../../../src/lib/cloister/uat-conflict-agent.js';
import type { ConflictContext } from '../../../../src/lib/cloister/uat-generation-engine.js';

const CTX: ConflictContext = {
  feature: { issueId: 'PAN-3', title: 'Third feature', branch: 'feature/pan-3', conflictsWith: ['PAN-1'] },
  mergedIssueIds: ['PAN-1', 'PAN-2'],
  conflictingIssueIds: ['PAN-1'],
  branchName: 'uat/pan-otter-0610',
  worktreePath: '/proj/workspaces/uat-pan-otter-0610',
};

function makeDeps(overrides: Partial<ConflictAgentDeps> = {}): ConflictAgentDeps & {
  commits: string[];
} {
  const commits: string[] = [];
  return {
    commits,
    listConflictedFiles: async () => ['src/x.ts', 'src/y.ts'],
    stagedFiles: async () => ['src/auto-merged.ts'],
    runAgent: async () => {},
    filesWithConflictMarkers: async () => [],
    unsafeChangedFiles: async () => [],
    discardFiles: async () => {},
    stageFiles: async () => {},
    hasUnmergedEntries: async () => false,
    commitMerge: async (_cwd, message) => { commits.push(message); },
    headSha: async () => 'resolved-sha-123',
    log: () => {},
    ...overrides,
  };
}

describe('buildConflictAgentHook — success', () => {
  it('runs the agent, verifies, commits the merge, and returns the resolution', async () => {
    const deps = makeDeps();
    const runAgent = vi.fn(deps.runAgent);
    const hook = buildConflictAgentHook({ deps: { ...deps, runAgent } });

    const result = await hook(CTX);

    expect(result).toEqual({ files: ['src/x.ts', 'src/y.ts'], commitSha: 'resolved-sha-123' });
    expect(runAgent).toHaveBeenCalledTimes(1);
    const args = runAgent.mock.calls[0]![0];
    expect(args.cwd).toBe(CTX.worktreePath);
    expect(args.timeoutMs).toBe(DEFAULT_CONFLICT_TIMEOUT_MS);
    // merge commit: standard subject (commitlint default-ignores), marker in body
    expect(deps.commits).toHaveLength(1);
    expect(deps.commits[0]).toMatch(/^Merge branch 'feature\/pan-3' into uat\/pan-otter-0610\n/);
    expect(deps.commits[0]).toContain('uat-assembly: resolve PAN-3 <-> PAN-1');
    expect(deps.commits[0]).toContain('files: src/x.ts, src/y.ts');
  });

  it('builds a prompt that names the feature, counterpart, and files, and forbids scope creep', () => {
    const prompt = buildConflictResolutionPrompt(CTX, ['src/x.ts']);
    expect(prompt).toContain('feature/pan-3');
    expect(prompt).toContain('PAN-3');
    expect(prompt).toContain('PAN-1');
    expect(prompt).toContain('src/x.ts');
    expect(prompt).toContain('Change NOTHING beyond');
    expect(prompt).toContain('Do not run git commands');
  });
});

describe('default runAgent (PAN-7479, PAN-7457)', () => {
  let dir: string;
  let prevPath: string | undefined;
  let prevAdvisor: string | undefined;
  let prevMemory: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uat-conflict-claude-'));
    prevPath = process.env['PATH'];
    prevAdvisor = process.env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'];
    prevMemory = process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'];
    const fakeClaude = join(dir, 'claude');
    writeFileSync(fakeClaude, `#!/bin/sh\nenv > '${join(dir, 'env.txt')}'\n`);
    chmodSync(fakeClaude, 0o755);
    process.env['PATH'] = `${dir}${delimiter}${prevPath ?? ''}`;
    // An agent's own shell carries `1`; only the hook may set it here.
    process.env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'] = '0';
    process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '0';
  });

  afterEach(() => {
    process.env['PATH'] = prevPath;
    if (prevAdvisor === undefined) delete process.env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'];
    else process.env['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'] = prevAdvisor;
    if (prevMemory === undefined) delete process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'];
    else process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = prevMemory;
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the claude process without the advisor tool or native memory', async () => {
    const { runAgent: _fake, ...deps } = makeDeps();

    await buildConflictAgentHook({ deps })({ ...CTX, worktreePath: dir });

    const env = readFileSync(join(dir, 'env.txt'), 'utf-8').split('\n');
    expect(env).toContain('CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1');
    expect(env).toContain('CLAUDE_CODE_DISABLE_AUTO_MEMORY=1');
  });
});

describe('repo scoping (PAN-3093)', () => {
  const POLY_CTX: ConflictContext = { ...CTX, repoKey: 'api' };

  it('names the repo in the prompt when repoKey is set', () => {
    const prompt = buildConflictResolutionPrompt(POLY_CTX, ['src/x.ts']);
    expect(prompt).toContain('inside the api repo of a UAT batch assembly worktree');
  });

  it('leaves the prompt byte-identical to the monorepo prompt when repoKey is absent', () => {
    // The only difference between the two prompts must be the opening line, so
    // a monorepo assembly sees exactly the text it saw before per-repo scoping.
    const monorepo = buildConflictResolutionPrompt(CTX, ['src/x.ts']);
    const polyrepo = buildConflictResolutionPrompt(POLY_CTX, ['src/x.ts']);

    expect(monorepo).toContain('inside a UAT batch assembly worktree');
    expect(monorepo).not.toContain('api repo');
    expect(monorepo.split('\n').slice(1)).toEqual(polyrepo.split('\n').slice(1));
  });

  it('tags log lines with the repo key when set, and omits it when absent', async () => {
    const polyLogs: string[] = [];
    const monoLogs: string[] = [];
    // filesWithConflictMarkers returning a file drives the hook down a logging
    // failure path without needing any real git.
    const failing = { filesWithConflictMarkers: async () => ['src/x.ts'] };

    await buildConflictAgentHook({
      deps: { ...makeDeps({ ...failing, log: (m) => polyLogs.push(m) }) },
    })(POLY_CTX);
    await buildConflictAgentHook({
      deps: { ...makeDeps({ ...failing, log: (m) => monoLogs.push(m) }) },
    })(CTX);

    expect(polyLogs.join('\n')).toContain('uat/pan-otter-0610 api PAN-3');
    expect(monoLogs.join('\n')).toContain('uat/pan-otter-0610 PAN-3');
    expect(monoLogs.join('\n')).not.toContain('api');
  });
});

describe('buildConflictAgentHook — failure paths all return null (never throw)', () => {
  it('agent spawn/timeout failure', async () => {
    const hook = buildConflictAgentHook({
      deps: makeDeps({ runAgent: async () => { throw new Error('ETIMEDOUT'); } }),
    });
    await expect(hook(CTX)).resolves.toBeNull();
  });

  it('conflict markers remain after the agent ran', async () => {
    const deps = makeDeps({ filesWithConflictMarkers: async () => ['src/x.ts'] });
    const hook = buildConflictAgentHook({ deps });
    await expect(hook(CTX)).resolves.toBeNull();
    expect(deps.commits).toHaveLength(0);
  });

  it('unmerged index entries remain after staging', async () => {
    const deps = makeDeps({ hasUnmergedEntries: async () => true });
    const hook = buildConflictAgentHook({ deps });
    await expect(hook(CTX)).resolves.toBeNull();
    expect(deps.commits).toHaveLength(0);
  });

  it('rejects and cleans agent edits outside the conflicted-file allowlist', async () => {
    const discarded: string[][] = [];
    const deps = makeDeps({
      unsafeChangedFiles: async () => ['src/prompt-injected.ts'],
      discardFiles: async (_cwd, files) => { discarded.push([...files]); },
    });
    const hook = buildConflictAgentHook({ deps });

    await expect(hook(CTX)).resolves.toBeNull();

    expect(discarded).toEqual([['src/prompt-injected.ts']]);
    expect(deps.commits).toHaveLength(0);
  });

  it('rejects cached diffs that newly stage non-conflicted paths', async () => {
    let calls = 0;
    const deps = makeDeps({
      stagedFiles: async () => {
        calls += 1;
        return calls === 1 ? ['src/auto-merged.ts'] : ['src/auto-merged.ts', 'src/prompt-injected.ts'];
      },
    });
    const hook = buildConflictAgentHook({ deps });

    await expect(hook(CTX)).resolves.toBeNull();

    expect(deps.commits).toHaveLength(0);
  });

  it('no unmerged paths at all (not a content conflict)', async () => {
    const deps = makeDeps({ listConflictedFiles: async () => [] });
    const runAgent = vi.fn(deps.runAgent);
    const hook = buildConflictAgentHook({ deps: { ...deps, runAgent } });
    await expect(hook(CTX)).resolves.toBeNull();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('commit rejection', async () => {
    const hook = buildConflictAgentHook({
      deps: makeDeps({ commitMerge: async () => { throw new Error('hook rejected'); } }),
    });
    await expect(hook(CTX)).resolves.toBeNull();
  });
});

describe('timebox plumbing', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('passes the configured timeout to the runner and gives up when it fires', async () => {
    // Simulated execFile timeout: rejects when the timer fires, like child_process
    // does with the `timeout` option — no real wall-clock waiting.
    const runAgent = vi.fn(({ timeoutMs }: { timeoutMs: number }) =>
      new Promise<void>((_resolve, reject) => {
        setTimeout(() => reject(new Error('spawn claude ETIMEDOUT')), timeoutMs);
      }),
    );
    const hook = buildConflictAgentHook({ timeoutMs: 30_000, deps: makeDeps({ runAgent }) });

    const pending = hook(CTX);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBeNull();
    expect(runAgent.mock.calls[0]![0].timeoutMs).toBe(30_000);
  });
});
