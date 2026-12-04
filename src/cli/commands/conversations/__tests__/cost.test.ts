/**
 * Regression tests for `pan conversations cost` (PAN-457).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../../tests/helpers/overdeck-test-db.js';
import { invalidateDisplayConfig } from '../../../../lib/currency/display-config.js';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, {
    get: () => new Proxy(identity, { get: () => identity }),
  });
  return { default: chalk };
});

let odb: OverdeckTestDb;
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  // Pin OVERDECK_HOME to a config-free temp dir so a developer machine's
  // display.currency never changes these cost-formatted assertions (NFR-4).
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'conversations-cost-cli-home-'));
  process.env.OVERDECK_HOME = home;
  invalidateDisplayConfig();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  vi.clearAllMocks();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  invalidateDisplayConfig();
});

async function seedSessions() {
  const { upsertDiscoveredSession } = await import('../../../../lib/overdeck/discovered-sessions.js');
  const workspaces = ['/home/user/Projects/alpha', '/home/user/Projects/beta', '/home/user/Projects/alpha'];
  const models = ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-6'];
  const costs = [0.10, 0.05, 0.20];
  const days = ['2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z', '2025-01-01T00:00:00Z'];

  for (let i = 0; i < 3; i++) {
    upsertDiscoveredSession({
      jsonlPath: `/fake/cost-${i}.jsonl`,
      workspacePath: workspaces[i],
      workspaceHash: `hash${i}`,
      messageCount: 5,
      firstTs: days[i],
      lastTs: days[i],
      modelsUsed: [models[i]],
      primaryModel: models[i],
      tokenInput: 500,
      tokenOutput: 1000,
      estimatedCost: costs[i],
      toolsUsed: [],
      filesTouched: [],
      overdeckManaged: false,
      panIssueId: null,
      panAgentId: null,
      fileSize: 512,
      fileMtime: days[i],
      tags: [],
    });
  }
}

describe('costAction', () => {
  it('prints "no sessions" when db is empty', async () => {
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({});

    expect(logs.join('')).toContain('No sessions found');
  });

  it('groups by workspace by default', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({});

    const output = logs.join('\n');
    expect(output).toContain('workspace');
    expect(output).toContain('/home/user/Projects/alpha');
    expect(output).toContain('/home/user/Projects/beta');
  });

  it('groups by model when --by model', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({ by: 'model' });

    const output = logs.join('\n');
    expect(output).toContain('model');
    expect(output).toContain('claude-sonnet-4-6');
    expect(output).toContain('claude-haiku-4-5');
  });

  it('groups by day when --by day', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({ by: 'day' });

    const output = logs.join('\n');
    expect(output).toContain('2025-01-01');
    expect(output).toContain('2025-01-02');
  });

  it('groups by month when --by month', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({ by: 'month' });

    const output = logs.join('\n');
    expect(output).toContain('2025-01');
  });

  it('outputs JSON format when --json', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({ json: true });

    const parsed = JSON.parse(logs.join(''));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toHaveProperty('estimatedCost');
    // Sorted by cost descending
    for (let i = 1; i < parsed.length; i++) {
      expect(parsed[i - 1].estimatedCost).toBeGreaterThanOrEqual(parsed[i].estimatedCost);
    }
  });

  it('dashboard workspace aggregate matches CLI workspace JSON semantics', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const { aggregateDiscoveredSessionCostBy } = await import('../../../../lib/overdeck/discovered-sessions.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({ json: true, by: 'workspace' });

    const cliRows = JSON.parse(logs.join('')) as Array<{
      key: string;
      sessions: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCost: number;
    }>;
    const dashboardRows = aggregateDiscoveredSessionCostBy('workspace').entries.map((entry) => ({
      key: entry.key,
      sessions: entry.sessionCount,
      inputTokens: entry.totalTokensIn,
      outputTokens: entry.totalTokensOut,
      estimatedCost: entry.totalCost,
    }));

    expect(dashboardRows).toEqual(cliRows);
  });

  it('total row matches sum of all session costs', async () => {
    await seedSessions();
    const { costAction } = await import('../cost.js');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg ?? '')));

    await costAction({});

    // Total cost = 0.10 + 0.05 + 0.20 = 0.35
    const output = logs.join('\n');
    expect(output).toContain('$0.35');
  });
});
