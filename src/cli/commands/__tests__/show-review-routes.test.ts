/** PAN-7867: `pan show` prints why each review route was chosen, also after the workspace is gone. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ readError: null as Error | null }));
vi.mock('../../../lib/overdeck/derived-issue-state.js', () => ({ getDerivedIssueState: async () => ({ issueId: 'PAN-7', state: 'closed' }) }));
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
vi.mock('../../../lib/cloister/review-route-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/cloister/review-route-records.js')>();
  return {
    ...actual,
    listReviewRoutes: (issueId: string) => {
      if (mocks.readError) throw mocks.readError;
      return actual.listReviewRoutes(issueId);
    },
  };
});

import { getOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { showCommand } from '../show.js';

const MIN = 60_000;
const at = (day: number, minutes = 0): number => new Date(2026, 11, day, 14, 5 + minutes).getTime();
let lines: string[];
const shown = async (): Promise<string> => { await showCommand('PAN-7'); return lines.join('\n').replace(/\u001b\[\d+m/g, ''); };

function decide(day: number, mode: 'quick' | 'full', rule: string): number {
  return Number(getOverdeckDatabase().prepare(`INSERT INTO review_route_decisions (issue_id, run_id, commit_ref, mode, rule, policy_version, chosen_roles, skipped_roles, workspace_path, decided_at)
    VALUES ('PAN-7', 'run', NULL, ?, ?, 1, '["combined"]', '["synthesis"]', '/gone', ?)`).run(mode, rule, at(day)).lastInsertRowid);
}

beforeEach(() => {
  mocks.readError = null;
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line ?? '')); });
  getOverdeckDatabase().exec('DELETE FROM review_route_outcomes; DELETE FROM review_route_decisions; DELETE FROM cost_events;');
});

afterEach(() => { vi.restoreAllMocks(); });

describe('pan show review routes (PAN-7867)', () => {
  function fourRoutes(): void {
    decide(14, 'quick', 'strike');
    decide(15, 'quick', 'default');
    const closed = decide(16, 'quick', 'global-config');
    getOverdeckDatabase().prepare("INSERT INTO review_route_outcomes (decision_id, verdict, reviewer_done_at, verdict_at, reports) VALUES (?, 'APPROVED', ?, ?, '[]')")
      .run(closed, at(16, 12), at(16, 12));
    getOverdeckDatabase().prepare("INSERT INTO cost_events (ts, agent_id, cost, input) VALUES (?, 'agent-pan-7-review', 1.34, 10)").run(at(16, 1));
    decide(17, 'quick', 'request');
  }

  it('prints the last three with their reason, and verdict, time and cost when there is an outcome', async () => {
    fourRoutes();
    const text = await shown();
    const section = text.slice(text.indexOf('  review routes:')).split('\n').slice(0, 6);
    expect(section).toEqual([
      '  review routes:',
      expect.stringMatching(/^ {4}Dec 15, 14:05 {2}Review route: quick.*Why: nothing sets roles\.review\.mode, so the default applies\..*No verdict was recorded\.$/),
      expect.stringMatching(/^ {4}Dec 16, 14:05 {2}Review route: quick.*Why: config\.yaml sets roles\.review\.mode\./),
      `${' '.repeat(19)}Quick review: approved after 12 min. Cost: $1.34.`,
      expect.stringMatching(/^ {4}Dec 17, 14:05 {2}Review route: quick.*Why: this mode was chosen for this run\..*No verdict yet\.$/),
      '',
    ]);
  });

  it('puts every record in --json, with null for what is not known', async () => {
    fourRoutes();
    await showCommand('PAN-7', { json: true });
    const { reviewRoutes } = JSON.parse(lines.join('\n')) as { reviewRoutes: unknown[] };
    expect(reviewRoutes).toHaveLength(4);
    expect(reviewRoutes[2]).toMatchObject({ chosenRoles: ['combined'], skippedRoles: ['synthesis'], rule: 'global-config', policyVersion: 1, commitRef: null, elapsedMs: 12 * MIN, cost: { billedUsd: 1.34 } });
    expect(reviewRoutes[3]).toMatchObject({ rule: 'request', outcome: null, elapsedMs: null, cost: { billedUsd: null, coveredUsd: null, rolesWithoutUsage: ['combined'] } });
    expect(JSON.stringify(reviewRoutes)).not.toContain('/gone');
  });

  it('prints no section without records', async () => {
    expect(await shown()).not.toContain('review routes');
  });

  it('says when the records cannot be read, and prints the rest', async () => {
    mocks.readError = new Error('SQLITE_BUSY');
    const text = await shown();
    expect(text).toContain('review routes: could not be read');
    expect(text).toContain('state    closed');
    lines = [];
    await showCommand('PAN-7', { json: true });
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ state: 'closed', reviewRoutes: null });
  });
});
