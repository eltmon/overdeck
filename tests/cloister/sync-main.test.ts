/**
 * Tests for syncMainIntoWorkspace and scanForConflictMarkers (PAN-242)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
const spawnRunMock = vi.hoisted(() => vi.fn());

// ---------------------------------------------------------------------------
// Module mocks (must be declared before imports that use them)
// ---------------------------------------------------------------------------

// PAN-6702: git runs with the registered git dir's environment; exec is mocked, so any env serves.
vi.mock('../../src/lib/git/trusted-git-env.js', () => ({ workspaceRootGitEnv: async () => ({ ...process.env }) }));

vi.mock('../../src/lib/git/private-worktree.js', async () => (await import('../helpers/fake-private-worktree.js')).fakePrivateWorktree());

const activityRows = vi.hoisted(() => [] as Array<{ level: string; audience: string; issueId?: string; message: string }>);
vi.mock('../../src/lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/activity-logger.js')>()),
  emitActivityEntry: (row: (typeof activityRows)[number]) => { activityRows.push(row); },
}));

vi.mock('../../src/lib/cloister/specialists.js', () => ({
  getTmuxSessionName: vi.fn((name: string, projectKey?: string) =>
    projectKey ? `specialist-${projectKey}-${name}` : `specialist-${name}`
  ),
  isRunning: vi.fn(() => true),
}));

vi.mock('../../src/lib/agents.js', () => ({
  spawnRun: spawnRunMock,
}));

vi.mock('../../src/lib/projects.js', () => ({
  resolveProjectFromIssue: vi.fn().mockReturnValue(null),
  resolveProjectFromIssueSync: vi.fn().mockReturnValue(null),
}));

vi.mock('../../src/lib/git-utils.js', () => ({
  cleanupStaleLocks: vi.fn().mockResolvedValue({ found: [], removed: [], errors: [] }),
}));

// Hoist tmux mock so factory can reference it
const tmuxCapturePaneAsyncMock = vi.hoisted(() => vi.fn<[string], Promise<string>>().mockResolvedValue(''));

vi.mock('../../src/lib/tmux.js', () => ({
  capturePaneAsync: tmuxCapturePaneAsyncMock,
  sessionExists: vi.fn().mockReturnValue(true),
  sessionExistsSync: vi.fn().mockReturnValue(true),
  sessionExistsAsync: vi.fn().mockResolvedValue(true),
  sendKeysAsync: vi.fn().mockResolvedValue(undefined),
  listSessionNamesAsync: vi.fn().mockResolvedValue(['specialist-merge-agent']),
  createSessionAsync: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn(),
  killSessionSync: vi.fn(),
  killSessionAsync: vi.fn().mockResolvedValue(undefined),
  listPaneValues: vi.fn().mockReturnValue([]),
  listPaneValuesAsync: vi.fn().mockResolvedValue([]),
}));

// Hoist the exec mock so it is available inside vi.mock factory
const execMock = vi.hoisted(() =>
  vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>()
    .mockResolvedValue({ stdout: '', stderr: '' })
);

const operationHeads = vi.hoisted(() => new Set<string>());
const operationHeadFromCommand = (cmd: string) =>
  cmd.match(/git rev-parse -q --verify (MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD)/)?.[1];

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');

  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    const operationHead = operationHeadFromCommand(cmd);
    if (operationHead) {
      if (operationHeads.has(operationHead)) callback(null, 'deadbeef\n', '');
      else callback(Object.assign(new Error('ref not found'), { code: 1 }), '', '');
      return { pid: 4242, kill: vi.fn() };
    }
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout }) => callback(null, stdout, ''))
      .catch((err) => callback(err, '', ''));
  }

  function execFile(file: string, argsOrOptionsOrCb: any, optionsOrCb?: any, maybeCallback?: any) {
    const callback = typeof argsOrOptionsOrCb === 'function'
      ? argsOrOptionsOrCb
      : typeof optionsOrCb === 'function'
        ? optionsOrCb
        : maybeCallback;
    const args = Array.isArray(argsOrOptionsOrCb) ? argsOrOptionsOrCb.join(' ') : '';
    const cmd = args ? `${file} ${args}` : file;
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : typeof argsOrOptionsOrCb === 'object' ? argsOrOptionsOrCb : undefined)
      .then(({ stdout }) => callback(null, stdout, ''))
      .catch((err) => callback(err, '', ''));
  }

  (exec as any)[kCustom] = (cmd: string, opts?: any) => {
    const operationHead = operationHeadFromCommand(cmd);
    if (operationHead) {
      return operationHeads.has(operationHead)
        ? Promise.resolve({ stdout: 'deadbeef\n', stderr: '' })
        : Promise.reject(Object.assign(new Error('ref not found'), { code: 1 }));
    }
    return execMock(cmd, opts);
  };
  // execFile's promisified form is called as (file, args, opts). Translate
  // that to the {cmd, opts} shape execMock expects, so test mocks that match
  // on `cmd.includes('tmux capture-pane')` still resolve correctly for the
  // async tmux helpers in src/lib/tmux.ts.
  (execFile as any)[kCustom] = (file: string, args?: string[], opts?: any) => {
    const cmd = Array.isArray(args) && args.length > 0 ? `${file} ${args.join(' ')}` : file;
    const operationHead = operationHeadFromCommand(cmd);
    if (operationHead) {
      return operationHeads.has(operationHead)
        ? Promise.resolve({ stdout: 'deadbeef\n', stderr: '' })
        : Promise.reject(Object.assign(new Error('ref not found'), { code: 1 }));
    }
    return execMock(cmd, opts);
  };

  return { exec, execFile, spawn: vi.fn() };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    appendFileSync: vi.fn(), // suppress activity log writes
    readFileSync: vi.fn((path: string, ...args: any[]) => {
      // Return a minimal sync-main.md template (with frontmatter) so renderPrompt works
      if (String(path).includes('sync-main.md')) {
        return '---\nname: sync-main\ndescription: Sync main into workspace\nrequires:\n  - projectPath\n  - workspaceBranch\n  - issueId\n  - conflictFiles\noptional: []\n---\nSYNC TASK for {{issueId}} in {{projectPath}} branch {{workspaceBranch}}\nConflicts:\n{{{conflictFiles}}}';
      }
      return actual.readFileSync(path, ...args);
    }),
    existsSync: vi.fn((path: string) => {
      if (String(path).includes('sync-main.md')) return true;
      return actual.existsSync(path);
    }),
  };
});

// Import under test (after mocks)
import {
  isSyncMainMainPreferredPath,
  syncMainIntoWorkspace,
} from '../../src/lib/cloister/merge-agent.js';
import { cleanupStaleLocks } from '../../src/lib/git-utils.js';
import { HEAD_SHA, MERGED_SHA, PRIVATE_TREE, TARGET_SHA } from '../helpers/fake-private-worktree.js';

/** What git answers in the private tree for an origin/main the workspace lacks (PAN-6855). */
function privateTreeAnswer(cmd: string): { stdout: string; stderr: string } | null {
  if (cmd === 'git rev-parse --verify FETCH_HEAD') return { stdout: `${TARGET_SHA}\n`, stderr: '' };
  if (cmd === 'git rev-parse --verify HEAD') return { stdout: `${MERGED_SHA}\n`, stderr: '' };
  if (cmd === `git rev-list --count ${HEAD_SHA}..${TARGET_SHA}`) return { stdout: '1\n', stderr: '' };
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockExecSequence(responses: Record<string, { stdout: string; stderr?: string; throws?: boolean }>) {
  execMock.mockImplementation(async (cmd: string) => {
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) {
        if (response.throws) {
          const err: any = new Error(`Command failed: ${cmd}`);
          err.stdout = response.stdout || '';
          err.stderr = response.stderr || '';
          throw err;
        }
        return { stdout: response.stdout, stderr: response.stderr || '' };
      }
    }
    return { stdout: '', stderr: '' };
  });
}

// ---------------------------------------------------------------------------
// scanForConflictMarkers tests (unit — uses mocked exec)
// ---------------------------------------------------------------------------


describe('isSyncMainMainPreferredPath', () => {
  it('matches only pipeline-owned sync state paths', () => {
    expect(isSyncMainMainPreferredPath('.pan/continues/PAN-1.vbrief.json')).toBe(true);
    expect(isSyncMainMainPreferredPath('.pan/specs/PAN-1.vbrief.json')).toBe(true);
    expect(isSyncMainMainPreferredPath('.tasks/issues.jsonl')).toBe(false);

    expect(isSyncMainMainPreferredPath('.pan/continue.json')).toBe(false);
    expect(isSyncMainMainPreferredPath('.pan/spec.vbrief.json')).toBe(false);
    expect(isSyncMainMainPreferredPath('src/foo.ts')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// syncMainIntoWorkspace tests
// ---------------------------------------------------------------------------

describe('syncMainIntoWorkspace', () => {
  const PROJECT_PATH = '/fake/workspace';
  const ISSUE_ID = 'PAN-242';

  beforeEach(() => {
    vi.clearAllMocks();
    operationHeads.clear();
    activityRows.length = 0;
    (cleanupStaleLocks as any).mockResolvedValue({ found: [], removed: [], errors: [] });
  });

  describe('pre-flight: uncommitted changes', () => {
    it('blocks and returns failure when workspace has uncommitted changes', async () => {
      execMock.mockImplementation(async (cmd: string) => {
        if (cmd.includes('git status --porcelain')) {
          return { stdout: 'M src/foo.ts\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/uncommitted changes/i);
      // Must not have attempted a fetch
      expect(execMock).not.toHaveBeenCalledWith(
        expect.stringContaining('git fetch'),
        expect.anything(),
      );
    });

    it('proceeds when workspace is clean', async () => {
      mockExecSequence({
        'git status --porcelain': { stdout: '' },
        'git fetch origin main': { stdout: '' },
        'git rev-list --count': { stdout: '0\n' },
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(true);
      expect(result.alreadyUpToDate).toBe(true);
    });
  });

  describe('already up to date', () => {
    it('returns alreadyUpToDate: true, and merges nothing, when the branch has the target', async () => {
      mockExecSequence({
        'git status --porcelain': { stdout: '' },
        'git fetch origin main': { stdout: '' },
        'git rev-list --count': { stdout: '0\n' },
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(true);
      expect(result.alreadyUpToDate).toBe(true);
      expect(result.commitCount).toBeUndefined();
      expect(execMock.mock.calls.some(([cmd]) => cmd.startsWith('git merge'))).toBe(false);
    });
  });

  describe('clean merge (no conflicts)', () => {
    it('returns success with commit count and changed files', async () => {
      execMock.mockImplementation(async (cmd: string) => {
        const answer = privateTreeAnswer(cmd);
        if (answer) return answer;
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        if (cmd.includes('git fetch origin main')) return { stdout: '', stderr: '' };
        if (cmd.startsWith('git merge -m')) return { stdout: 'Updating abc..def\nFast-forward\n src/api.ts | 5 +++++\n', stderr: '' };
        if (cmd.includes(`git diff --name-only ${HEAD_SHA} ${MERGED_SHA}`)) return { stdout: 'src/api.ts\nsrc/config.ts\n', stderr: '' };
        if (cmd.includes(`git log ${HEAD_SHA}..${MERGED_SHA} --oneline`)) return { stdout: 'abc1234 fix: patch auth\ndef5678 fix: update deps\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(true);
      expect(result.alreadyUpToDate).toBeUndefined();
      expect(result.commitCount).toBe(2);
      expect(result.changedFiles).toEqual(['src/api.ts', 'src/config.ts']);
    });

    it('returns success with zero stats when diff commands fail (non-fatal)', async () => {
      execMock.mockImplementation(async (cmd: string) => {
        const answer = privateTreeAnswer(cmd);
        if (answer) return answer;
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        if (cmd.includes('git fetch origin main')) return { stdout: '', stderr: '' };
        if (cmd.startsWith('git merge -m')) return { stdout: 'Updating abc..def\nFast-forward\n', stderr: '' };
        // Simulate diff/log commands failing
        if (cmd.startsWith('git diff --name-only a') || cmd.startsWith('git log')) {
          const err: any = new Error('bad object');
          throw err;
        }
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(true);
      // Stats fall back gracefully
      expect(result.changedFiles).toEqual([]);
      expect(result.commitCount).toBe(0);
    });
  });

  describe('fetch failure', () => {
    it('returns failure when git fetch fails', async () => {
      execMock.mockImplementation(async (cmd: string) => {
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        if (cmd.includes('git fetch origin main')) {
          const err: any = new Error('Could not resolve host: github.com');
          throw err;
        }
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/Failed to fetch/i);
    });
  });

  describe('conflict handling — operator-resolved (PAN-1531)', () => {
    it('auto-resolves pipeline-owned conflicts with origin/main', async () => {
      let conflictScanCount = 0;
      execMock.mockImplementation(async (cmd: string) => {
        const answer = privateTreeAnswer(cmd);
        if (answer) return answer;
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        if (cmd.includes('git fetch origin main')) return { stdout: '', stderr: '' };
        if (cmd.startsWith('git merge -m')) {
          const err: any = new Error('CONFLICT (content): Merge conflict in .pan/continues/PAN-1.vbrief.json');
          err.stdout = [
            'Auto-merging .pan/continues/PAN-1.vbrief.json',
            'CONFLICT (content): Merge conflict in .pan/continues/PAN-1.vbrief.json',
            '',
          ].join('\n');
          err.stderr = '';
          throw err;
        }
        if (cmd.includes('git diff --name-only --diff-filter=U')) {
          conflictScanCount += 1;
          return {
            stdout: conflictScanCount === 1
              ? '.pan/continues/PAN-1.vbrief.json\n'
              : '',
            stderr: '',
          };
        }
        if (cmd.includes('git rm -r --quiet --ignore-unmatch -- .pan/continues')) return { stdout: '', stderr: '' };
        if (cmd.includes('git rm -r --quiet --ignore-unmatch -- .pan/specs')) return { stdout: '', stderr: '' };
        if (cmd.includes(`git checkout ${TARGET_SHA} -- .pan/continues`)) return { stdout: '', stderr: '' };
        if (cmd.includes(`git checkout ${TARGET_SHA} -- .pan/specs`)) return { stdout: '', stderr: '' };
        if (cmd.includes('git add -A -- .pan/continues')) return { stdout: '', stderr: '' };
        if (cmd.includes('git add -A -- .pan/specs')) return { stdout: '', stderr: '' };
        if (cmd.includes('git commit --no-edit')) return { stdout: '[feature abc123] Merge remote-tracking branch origin/main\n', stderr: '' };
        if (cmd.includes(`git diff --name-only ${HEAD_SHA} ${MERGED_SHA}`)) return { stdout: '.pan/continues/PAN-1.vbrief.json\n', stderr: '' };
        if (cmd.includes(`git log ${HEAD_SHA}..${MERGED_SHA} --oneline`)) return { stdout: 'abc1234 Merge remote-tracking branch origin/main\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(true);
      expect(result.conflictFiles).toBeUndefined();
      expect(result.changedFiles).toEqual(['.pan/continues/PAN-1.vbrief.json']);
      expect(result.commitCount).toBe(1);
      expect(execMock).not.toHaveBeenCalledWith(
        expect.stringContaining('git merge --abort'),
        expect.anything(),
      );
    });

    it('returns failure with conflict files when git merge has conflicts', async () => {
      execMock.mockImplementation(async (cmd: string) => {
        const answer = privateTreeAnswer(cmd);
        if (answer) return answer;
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        if (cmd.includes('git fetch origin main')) return { stdout: '', stderr: '' };
        if (cmd.startsWith('git merge -m')) {
          const err: any = new Error('CONFLICT (content): Merge conflict in src/foo.ts');
          err.stdout = 'Auto-merging src/foo.ts\nCONFLICT (content): Merge conflict in src/foo.ts\n';
          err.stderr = '';
          throw err;
        }
        if (cmd.includes('git diff --name-only --diff-filter=U')) return { stdout: 'src/foo.ts\n', stderr: '' };
        if (cmd.includes('git branch --show-current')) return { stdout: 'feature/pan-242\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      // Ship role no longer involved: the conflict is surfaced to the operator.
      expect(spawnRunMock).not.toHaveBeenCalledWith(ISSUE_ID, 'ship', expect.anything());
      expect(result.success).toBe(false);
      expect(result.conflictFiles).toContain('src/foo.ts');
      expect(result.reason).toMatch(/conflict/i);
      // The merge ran in the private tree, so there is nothing to abort in the workspace.
      const merge = execMock.mock.calls.find(([cmd]) => cmd.startsWith('git merge'));
      expect(merge?.[1]).toMatchObject({ cwd: PRIVATE_TREE });
      // PAN-6732: a sync that stopped is a warning on the issue's timeline, not a success row without an issue.
      expect(activityRows.at(-1)).toMatchObject({
        level: 'warn', audience: 'timeline', issueId: ISSUE_ID, message: '1 conflict(s) in PAN-242: src/foo.ts',
      });
      expect(activityRows.every((row) => row.issueId === ISSUE_ID)).toBe(true);
    });
  });

  describe('git lock cleanup', () => {
    it('blocks when git processes are running (detected via lock cleanup)', async () => {
      (cleanupStaleLocks as any).mockResolvedValue({
        found: ['/fake/.git/index.lock'],
        removed: [],
        errors: [{ file: '/fake/.git/index.lock', error: 'Git processes are running - not safe to remove locks' }],
      });

      execMock.mockImplementation(async (cmd: string) => {
        if (cmd.includes('git status --porcelain')) return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      const result = await syncMainIntoWorkspace(PROJECT_PATH, ISSUE_ID);

      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/git processes are running/i);
    });
  });
});
