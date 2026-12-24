/**
 * PAN-7128 WI-22: `pan show` prints an operator-push wait (status, the fix
 * text with the push command, each commit) and adds operatorPush to --json.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

const state: DerivedIssueState = {
  issueId: 'PAN-7',
  state: 'working',
  attention: 'awaiting-push',
  operatorPush: {
    status: 'push',
    at: '2026-12-23T10:00:00Z',
    fix: 'Ready, waiting for your push: 2 commit(s) on feature/pan-7 in /ws. Squash them if you want, then run git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7 and open the pull request. Overdeck links it and starts the review.',
    repos: [{
      repoKey: 'app', path: '/ws', branch: 'feature/pan-7', commitCount: 2, pushCommand: 'git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7',
      commits: [{ sha: 'abc12345ff', subject: 'feat: first item' }, { sha: 'def67890aa', subject: 'feat: second item' }],
    }],
  },
};

vi.mock('../../../lib/overdeck/derived-issue-state.js', () => ({ getDerivedIssueState: async () => state }));
vi.mock('../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents.js')>()),
  getAgentRuntimeStateSync: () => null,
  getAgentState: () => null,
}));
vi.mock('../../../lib/terminal-backends/select.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/terminal-backends/select.js')>()),
  hostTerminalBackendName: async () => 'herdr',
}));
vi.mock('../../../lib/overdeck/issue-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/issue-projects.js')>()),
  getReviewWorkspacePath: () => null,
}));
vi.mock('../../../lib/cv.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/cv.js')>()),
  readAgentCV: () => null,
}));

import { showCommand } from '../show.js';

let lines: string[];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line ?? '')); });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pan show for an operator-push wait (PAN-7128 ac3)', () => {
  it('prints the branch, each commit and the push command', async () => {
    await showCommand('PAN-7');
    const text = lines.join('\n');
    expect(text).toContain('push');
    expect(text).toContain('git -C /ws push --force-with-lease=feature/pan-7:abc0 origin HEAD:feature/pan-7');
    expect(text).toContain('feature/pan-7  abc12345 feat: first item');
    expect(text).toContain('feature/pan-7  def67890 feat: second item');
  });

  it('adds operatorPush to --json', async () => {
    await showCommand('PAN-7', { json: true });
    expect(JSON.parse(lines.join('\n')).operatorPush).toEqual(state.operatorPush);
  });
});
