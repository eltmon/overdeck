/**
 * Tests for agent directory cleanup (PAN-801)
 */

import { Effect } from 'effect';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  isValidAgentDirectoryName,
  isConversationDirectory,
  isExternalAgentDirectory,
  getAgentDirectoryIssueId,
  findOrphanedAgentDirs,
  cleanupAgentDirectories,
  findClosedIssueAgentDirs,
  cleanupClosedIssueAgentDirectories,
  CLOSED_ISSUE_AGENT_DIR_GRACE_MS,
} from '../agent-directory-cleanup.js';

let TEST_DIR: string;

const NOW_MS = Date.parse('2026-05-23T12:00:00.000Z');
const OLD_CLOSED_AT = new Date(NOW_MS - CLOSED_ISSUE_AGENT_DIR_GRACE_MS - 1).toISOString();
const RECENT_CLOSED_AT = new Date(NOW_MS - CLOSED_ISSUE_AGENT_DIR_GRACE_MS + 1).toISOString();

// Mock tmux module
vi.mock('../tmux.js', () => ({
  listSessionNames: vi.fn(),
}));

import { listSessionNames } from '../tmux.js';

beforeEach(() => {
  TEST_DIR = join(tmpdir(), `agent-cleanup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(TEST_DIR, { recursive: true });
  vi.mocked(listSessionNames).mockReset();
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

// ------------------------------------------------------------------
// isValidAgentDirectoryName
// ------------------------------------------------------------------

describe('isValidAgentDirectoryName', () => {
  it('accepts standard lowercase agent directories', () => {
    expect(isValidAgentDirectoryName('agent-pan-801')).toBe(true);
    expect(isValidAgentDirectoryName('agent-min-215')).toBe(true);
    expect(isValidAgentDirectoryName('agent-aur-42')).toBe(true);
  });

  it('accepts rally-format directories', () => {
    expect(isValidAgentDirectoryName('agent-f29698')).toBe(true);
    expect(isValidAgentDirectoryName('agent-us12345')).toBe(true);
    expect(isValidAgentDirectoryName('agent-us100-review')).toBe(true);
    expect(isValidAgentDirectoryName('agent-us100-slot-2')).toBe(true);
  });

  it('accepts durable planning directories', () => {
    expect(isValidAgentDirectoryName('planning-pan-801')).toBe(true);
    expect(isValidAgentDirectoryName('planning-min-5')).toBe(true);
  });

  it('rejects bare numeric agent directories', () => {
    expect(isValidAgentDirectoryName('agent-108')).toBe(false);
    expect(isValidAgentDirectoryName('agent-0')).toBe(false);
  });

  it('rejects uppercase issue IDs', () => {
    expect(isValidAgentDirectoryName('agent-MIN-791')).toBe(false);
    expect(isValidAgentDirectoryName('agent-PAN-123')).toBe(false);
  });

  it('rejects doubled prefixes', () => {
    expect(isValidAgentDirectoryName('agent-agent-pan-699')).toBe(false);
    expect(isValidAgentDirectoryName('agent-planning-pan-805')).toBe(false);
  });

  it('rejects old role-prefixed directories', () => {
    expect(isValidAgentDirectoryName('work-pan-208')).toBe(false);
    expect(isValidAgentDirectoryName('review-pan-646')).toBe(false);
    expect(isValidAgentDirectoryName('test-pan-646')).toBe(false);
    expect(isValidAgentDirectoryName('merge-pan-646')).toBe(false);
  });

  it('accepts strike directories (registered agents, never orphans)', () => {
    expect(isValidAgentDirectoryName('strike-pan-2895')).toBe(true);
    expect(isValidAgentDirectoryName('strike-min-215')).toBe(true);
  });

  it('rejects malformed strike directories', () => {
    expect(isValidAgentDirectoryName('strike-PAN-2895')).toBe(false);
    expect(isValidAgentDirectoryName('strike-2895')).toBe(false);
    expect(isValidAgentDirectoryName('strike-')).toBe(false);
  });

  it('accepts specialist role directories (review/test/ship convoy)', () => {
    expect(isValidAgentDirectoryName('agent-pan-457-review')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-review-correctness')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-review-security')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-review-performance')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-review-requirements')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-test')).toBe(true);
    expect(isValidAgentDirectoryName('agent-pan-457-ship')).toBe(true);
    expect(isValidAgentDirectoryName('agent-min-215-work-1')).toBe(true);
  });

  it('rejects multi-word test directories', () => {
    expect(isValidAgentDirectoryName('agent-pan-test-1')).toBe(false);
    expect(isValidAgentDirectoryName('agent-pan-sagox-1')).toBe(false);
    expect(isValidAgentDirectoryName('agent-fresh-ok-1777091978786-zqzy99')).toBe(false);
  });

  it('rejects conv-* and specialist-* directories', () => {
    expect(isValidAgentDirectoryName('conv-20260411-1125')).toBe(false);
    expect(isValidAgentDirectoryName('specialist-overdeck-test-agent')).toBe(false);
  });

  it('rejects unknown names', () => {
    expect(isValidAgentDirectoryName('random-dir')).toBe(false);
    expect(isValidAgentDirectoryName('agent')).toBe(false);
    expect(isValidAgentDirectoryName('planning')).toBe(false);
  });
});

// ------------------------------------------------------------------
// isConversationDirectory
// ------------------------------------------------------------------

describe('isConversationDirectory', () => {
  it('identifies conv-* directories', () => {
    expect(isConversationDirectory('conv-20260411-1125')).toBe(true);
    expect(isConversationDirectory('conv-20260425-025517-630')).toBe(true);
  });

  it('rejects non-conv directories', () => {
    expect(isConversationDirectory('agent-pan-801')).toBe(false);
    expect(isConversationDirectory('planning-pan-801')).toBe(false);
    expect(isConversationDirectory('random-dir')).toBe(false);
  });
});

describe('getAgentDirectoryIssueId', () => {
  it('extracts canonical issue IDs from role and slot agent directories', () => {
    expect(getAgentDirectoryIssueId('agent-pan-1052-ship')).toBe('PAN-1052');
    expect(getAgentDirectoryIssueId('agent-pan-1122-5')).toBe('PAN-1122');
    expect(getAgentDirectoryIssueId('agent-min-215-review-security')).toBe('MIN-215');
  });

  it('rejects unrelated and uppercase directory names', () => {
    expect(getAgentDirectoryIssueId('conv-20260411-1125')).toBeNull();
    expect(getAgentDirectoryIssueId('agent-PAN-1052-ship')).toBeNull();
  });
});

// ------------------------------------------------------------------
// findOrphanedAgentDirs
// ------------------------------------------------------------------

describe('findOrphanedAgentDirs', () => {
  it('returns empty array when agents dir does not exist', async () => {
    const result = await findOrphanedAgentDirs(join(TEST_DIR, 'nonexistent'));
    expect(result).toEqual([]);
  });

  it('returns empty array when all directories are valid agents with no stale planning', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed(['planning-pan-801']));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-801'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    expect(result).toEqual([]);
  });

  it('identifies legacy directories as orphaned but never conv-* directories', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'agent-108'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'work-pan-208'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'conv-20260411-1125'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'specialist-test-agent'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    const names = result.map((d) => d.name).sort();

    // conv-* dirs hold ohmypi/codex transcripts and must never be orphaned,
    // even with no running tmux session (2026-07-05 transcript-loss incident).
    expect(names).toEqual(['agent-108', 'specialist-test-agent', 'work-pan-208']);
    expect(result.every((d) => !d.hasRunningSession)).toBe(true);
  });

  it('never reports ext-* external agent registrations as orphaned (PAN-3920 D20)', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'ext-codex-plugin-x'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'ext-my-tool-job-1'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'work-pan-208'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    expect(result.map((d) => d.name)).toEqual(['work-pan-208']);
    expect(isExternalAgentDirectory('ext-codex-plugin-x')).toBe(true);
    expect(isExternalAgentDirectory('agent-pan-1')).toBe(false);
  });

  it('keeps a worker directory without an issue id', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-council_overdeck-worker-1'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'work-pan-208'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    expect(result.map((d) => d.name)).toEqual(['work-pan-208']);
  });

  it('preserves ended planning directories as durable history', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-569'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-min-787'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    const names = result.map((d) => d.name).sort();

    expect(names).toEqual([]);
  });

  it('preserves every planning directory regardless of terminal liveness', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed(['planning-pan-817']));

    mkdirSync(join(TEST_DIR, 'planning-pan-817'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-569'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    const names = result.map((d) => d.name).sort();

    expect(names).toEqual([]);
  });

  it('marks running legacy sessions as protected', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed(['specialist-test-agent']));

    mkdirSync(join(TEST_DIR, 'specialist-test-agent'), { recursive: true });

    const result = await findOrphanedAgentDirs(TEST_DIR);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('specialist-test-agent');
    expect(result[0].hasRunningSession).toBe(true);
  });

  it('never reports conv-* directories as orphaned, session running or not', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed(['conv-20260425-025517-630']));

    mkdirSync(join(TEST_DIR, 'conv-20260411-1125'), { recursive: true }); // ended, no session
    mkdirSync(join(TEST_DIR, 'conv-20260425-025517-630'), { recursive: true }); // live

    const result = await findOrphanedAgentDirs(TEST_DIR);
    expect(result).toEqual([]);
  });
});

// ------------------------------------------------------------------
// cleanupAgentDirectories
// ------------------------------------------------------------------

describe('cleanupAgentDirectories', () => {
  it('dry-run previews orphaned directories without deleting', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'agent-108'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-569'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'conv-20260411-1125'), { recursive: true });

    const result = await cleanupAgentDirectories({
      dryRun: true,
      agentsDir: TEST_DIR,
    });

    expect(result.totalOrphaned).toBe(1);
    expect(result.wouldRemove).toContain('agent-108');
    expect(result.wouldRemove).not.toContain('planning-pan-569');
    expect(result.wouldRemove).not.toContain('conv-20260411-1125');
    expect(result.removed).toEqual([]);
    expect(result.protected).toEqual([]);

    // Verify nothing was deleted
    expect(existsSync(join(TEST_DIR, 'agent-108'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'planning-pan-569'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'conv-20260411-1125'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'agent-pan-801'))).toBe(true);
  });

  it('prunes orphaned directories without deleting durable directories', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'agent-108'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-569'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'conv-20260411-1125'), { recursive: true });

    const result = await cleanupAgentDirectories({
      dryRun: false,
      force: true,
      agentsDir: TEST_DIR,
    });

    expect(result.totalOrphaned).toBe(1);
    expect(result.removed).toContain('agent-108');
    expect(result.removed).not.toContain('planning-pan-569');
    expect(result.removed).not.toContain('conv-20260411-1125');
    expect(result.wouldRemove).toEqual([]);
    expect(result.protected).toEqual([]);

    // Cleanup prunes regenerable contents; retention exclusively owns deletion.
    expect(existsSync(join(TEST_DIR, 'agent-108'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'planning-pan-569'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'conv-20260411-1125'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'agent-pan-801'))).toBe(true);
  });

  it('never touches valid agent directories', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    mkdirSync(join(TEST_DIR, 'agent-pan-801'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'agent-min-215'), { recursive: true });

    const result = await cleanupAgentDirectories({
      dryRun: false,
      force: true,
      agentsDir: TEST_DIR,
    });

    expect(result.totalOrphaned).toBe(0);
    expect(result.removed).toEqual([]);
    expect(existsSync(join(TEST_DIR, 'agent-pan-801'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'agent-min-215'))).toBe(true);
  });

  it('treats all planning and conversation directories as durable', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'planning-pan-817',
      'conv-20260425-025517-630',
    ]));

    mkdirSync(join(TEST_DIR, 'planning-pan-817'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'conv-20260425-025517-630'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'planning-pan-569'), { recursive: true });

    const result = await cleanupAgentDirectories({
      dryRun: false,
      force: true,
      agentsDir: TEST_DIR,
    });

    expect(result.totalOrphaned).toBe(0);
    expect(result.protected).not.toContain('conv-20260425-025517-630');
    expect(result.removed).toEqual([]);

    expect(existsSync(join(TEST_DIR, 'planning-pan-817'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'conv-20260425-025517-630'))).toBe(true);
    expect(existsSync(join(TEST_DIR, 'planning-pan-569'))).toBe(true);
  });

  it('handles empty agents directory', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));

    const result = await cleanupAgentDirectories({
      dryRun: false,
      force: true,
      agentsDir: TEST_DIR,
    });

    expect(result.totalOrphaned).toBe(0);
    expect(result.removed).toEqual([]);
    expect(result.protected).toEqual([]);
    expect(result.wouldRemove).toEqual([]);
  });
});

describe('closed issue agent directory cleanup', () => {
  it('finds old closed-issue agent directories by directory name', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    mkdirSync(join(TEST_DIR, 'agent-pan-1052-ship'), { recursive: true });

    const result = await findClosedIssueAgentDirs({
      agentsDir: TEST_DIR,
      nowMs: NOW_MS,
      issues: [{ identifier: 'PAN-1052', status: 'done', completedAt: OLD_CLOSED_AT }],
    });

    expect(result.map((dir) => dir.name)).toEqual(['agent-pan-1052-ship']);
    expect(result[0].issueId).toBe('PAN-1052');
    expect(result[0].hasRunningSession).toBe(false);
  });

  it('does not report recent closed issues or active issues', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    mkdirSync(join(TEST_DIR, 'agent-pan-1331-ship'), { recursive: true });
    mkdirSync(join(TEST_DIR, 'agent-pan-1419-work-1'), { recursive: true });

    const result = await findClosedIssueAgentDirs({
      agentsDir: TEST_DIR,
      nowMs: NOW_MS,
      issues: [
        { identifier: 'PAN-1331', status: 'done', completedAt: RECENT_CLOSED_AT },
        { identifier: 'PAN-1419', status: 'in_progress' },
      ],
    });

    expect(result).toEqual([]);
  });

  it('prunes old closed-issue agent directories without deleting durable state', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    mkdirSync(join(TEST_DIR, 'agent-pan-1190-review'), { recursive: true });
    writeFileSync(join(TEST_DIR, 'agent-pan-1190-review', 'pending.lock'), '', 'utf8');

    const result = await cleanupClosedIssueAgentDirectories({
      agentsDir: TEST_DIR,
      nowMs: NOW_MS,
      force: true,
      issues: [{ identifier: 'PAN-1190', status: 'closed', completedAt: OLD_CLOSED_AT }],
      isClosedNow: async () => true,
    });

    expect(result.removed).toEqual(['agent-pan-1190-review']);
    expect(existsSync(join(TEST_DIR, 'agent-pan-1190-review'))).toBe(true);
  });

  it.each([
    ['says that the issue is open', async () => false],
    ['does not answer', async () => { throw new Error('rate limit'); }],
  ])('keeps the directory of an issue that an old list calls closed when the tracker %s (PAN-7251)', async (_name, answer) => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    for (const dir of ['agent-pan-1190', 'agent-pan-1190-review']) {
      mkdirSync(join(TEST_DIR, dir), { recursive: true });
      writeFileSync(join(TEST_DIR, dir, 'pending.lock'), 'x', 'utf8');
    }
    const isClosedNow = vi.fn(answer);

    const result = await cleanupClosedIssueAgentDirectories({
      agentsDir: TEST_DIR,
      nowMs: NOW_MS,
      force: true,
      issues: [{ identifier: 'PAN-1190', status: 'closed', completedAt: OLD_CLOSED_AT }],
      isClosedNow,
    });

    expect(result.removed).toEqual([]);
    expect(result.protected.sort()).toEqual(['agent-pan-1190', 'agent-pan-1190-review']);
    expect(existsSync(join(TEST_DIR, 'agent-pan-1190', 'pending.lock'))).toBe(true);
    expect(isClosedNow.mock.calls).toEqual([['PAN-1190']]); // Once for the issue, not for each directory.
  });

  it('asks nothing about a directory with nothing left to remove, and names it no more (PAN-7517)', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    const dir = join(TEST_DIR, 'agent-pan-1190-review');
    mkdirSync(join(dir, 'codex-home', 'sessions'), { recursive: true });
    writeFileSync(join(dir, 'state.json'), '{}', 'utf8');
    writeFileSync(join(dir, 'codex-home', 'auth.json'), '{}', 'utf8');
    const isClosedNow = vi.fn(async () => true);
    const run = (over: object = {}) => cleanupClosedIssueAgentDirectories({
      agentsDir: TEST_DIR, nowMs: NOW_MS, force: true, isClosedNow, issues: [{ identifier: 'PAN-1190', status: 'closed', completedAt: OLD_CLOSED_AT }], ...over,
    });

    expect((await run({ dryRun: true })).wouldRemove).toEqual(['agent-pan-1190-review']);
    expect((await run()).removed).toEqual(['agent-pan-1190-review']);
    expect(existsSync(join(dir, 'codex-home', 'auth.json'))).toBe(false);
    expect(isClosedNow).toHaveBeenCalledTimes(1);

    // The next start.
    const nothing = { removed: [], protected: [], wouldRemove: [], totalCandidates: 0 };
    expect(await run()).toEqual(nothing);
    expect(await run({ dryRun: true })).toEqual(nothing);
    expect(isClosedNow).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, 'state.json'))).toBe(true);

    writeFileSync(join(dir, 'relay.sock'), '', 'utf8');
    expect((await run()).removed).toEqual(['agent-pan-1190-review']);
    expect(isClosedNow).toHaveBeenCalledTimes(2);
  });

  it('protects directories that contain JSONL session files', async () => {
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([]));
    const agentDir = join(TEST_DIR, 'agent-pan-1148-test');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'session.jsonl'), '{}\n', 'utf8');

    const result = await cleanupClosedIssueAgentDirectories({
      agentsDir: TEST_DIR,
      nowMs: NOW_MS,
      force: true,
      issues: [{ identifier: 'PAN-1148', canonicalStatus: 'done', completedAt: OLD_CLOSED_AT }],
    });

    expect(result.removed).toEqual([]);
    expect(result.protected).toEqual(['agent-pan-1148-test']);
    expect(existsSync(agentDir)).toBe(true);
    expect(existsSync(join(agentDir, 'session.jsonl'))).toBe(true);
  });
});
