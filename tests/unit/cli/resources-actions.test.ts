import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESOURCE_ACTION_CATALOG, RESOURCE_ACTION_IDS, type ResourceActionPreview } from '@overdeck/contracts';

import { runResourceAction, type ResourceActionCliDeps } from '../../../src/cli/commands/resources-actions.js';
import { registerResourceCommands } from '../../../src/cli/commands/resources.js';
import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';

// The registered verbs use the default deps; these stand in for the dashboard and process exit.
const callDashboardMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/dashboard-call.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/cli/commands/dashboard-call.js')>(),
  callDashboard: callDashboardMock,
}));
vi.mock('../../../src/cli/exit.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/cli/exit.js')>(),
  exitCli: vi.fn(async () => undefined),
}));

/**
 * PAN-5845 WI-10: `pan resources stop | release | release-finished` preview
 * through the resource action door and execute only with --yes. A fake
 * callDashboard; no dashboard is called.
 */

function preview(overrides: Partial<ResourceActionPreview> = {}): ResourceActionPreview {
  return {
    title: 'Stop the review agent of PAN-1',
    confirmLabel: 'Stop agent',
    items: [{ action: 'agent-stop', targetId: 'w1:p2', paneId: 'w1:p2', label: 'PAN-1 review agent · idle · m  (pane w1:p2)', refusal: null, ramBytes: 1, diskBytes: null, lastActivity: null }],
    whatHappens: ['Workspace and branch are kept (same as pan kill)'],
    ramBytesFreed: 1,
    unmeasuredCount: 0,
    diskBytesFreed: 0,
    confirmToken: 'tok-1',
    expiresAt: '2026-12-03T12:05:00.000Z',
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function fakeDeps(responses: Response[]) {
  const out: string[] = [];
  const err: string[] = [];
  const call = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected dashboard call');
    return next;
  });
  const deps: ResourceActionCliDeps = { callDashboard: call, out: (line) => out.push(line), err: (line) => err.push(line) };
  return { deps, call, out, err };
}

describe('runResourceAction', () => {
  it('previews without --yes, never executes, and says nothing was changed', async () => {
    const { deps, call, out } = fakeDeps([json(preview())]);
    const code = await runResourceAction([{ action: 'agent-stop', target: 'agent-pan-1-review' }], {}, deps);

    expect(code).toBe(0);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('/api/resources/actions/preview', {
      method: 'POST',
      body: { items: [{ action: 'agent-stop', target: 'agent-pan-1-review' }] },
    });
    expect(out).toContain('Nothing was changed. Run again with --yes to stop agent.');
  });

  it('executes the preview token with --yes and exits 0 when ok', async () => {
    const { deps, call, out } = fakeDeps([
      json(preview()),
      json({ ok: true, items: [{ action: 'agent-stop', targetId: 'w1:p2', paneId: 'w1:p2', label: 'PAN-1 review agent', outcome: 'done' }] }),
    ]);
    const code = await runResourceAction([{ action: 'agent-stop', target: 'agent-pan-1-review' }], { yes: true }, deps);

    expect(code).toBe(0);
    expect(call).toHaveBeenNthCalledWith(2, '/api/resources/actions/execute', { method: 'POST', body: { confirmToken: 'tok-1' } });
    expect(out).toContain('done  PAN-1 review agent');
  });

  it('exits 1 with --yes when every target is refused, without executing', async () => {
    const { deps, call, err } = fakeDeps([json(preview({ confirmToken: null, expiresAt: null }))]);
    const code = await runResourceAction([{ action: 'agent-stop', target: 'agent-pan-1-review' }], { yes: true }, deps);

    expect(code).toBe(1);
    expect(call).toHaveBeenCalledTimes(1);
    expect(err).toContain('Nothing to do: every target was refused.');
  });

  it('exits 1 when an executed item fails', async () => {
    const { deps } = fakeDeps([
      json(preview()),
      json({ ok: false, items: [{ action: 'agent-stop', targetId: 'w1:p2', paneId: 'w1:p2', label: 'x', outcome: 'failed', error: 'boom' }] }),
    ]);
    expect(await runResourceAction([{ action: 'agent-stop', target: 'w1:p2' }], { yes: true }, deps)).toBe(1);
  });

  it('prints the door error for a target not on the page', async () => {
    const { deps, err } = fakeDeps([json({ error: 'w9:p9 is not shown on the Resources page' }, 404)]);
    expect(await runResourceAction([{ action: 'agent-release', target: 'w9:p9' }], {}, deps)).toBe(1);
    expect(err).toEqual(['w9:p9 is not shown on the Resources page']);
  });

  it('tells the operator to start the dashboard when nothing answers', async () => {
    const err: string[] = [];
    const code = await runResourceAction([{ action: 'finished-release-all' }], {}, {
      callDashboard: async () => { throw new DashboardUnreachableError('ECONNREFUSED'); },
      out: () => {},
      err: (line) => err.push(line),
    });
    expect(code).toBe(1);
    expect(err).toEqual(['The dashboard is not running. Start it with pan up.']);
  });
});

describe('registerResourceCommands (FR-11)', () => {
  it('registers one resources subcommand per catalog pan verb', () => {
    const program = new Command();
    registerResourceCommands(program);
    const resources = program.commands.find((command) => command.name() === 'resources');
    const verbs = (resources?.commands ?? []).map((command) => `resources ${command.name()}`).sort();
    expect(verbs).toEqual(RESOURCE_ACTION_IDS.map((id) => RESOURCE_ACTION_CATALOG[id].panVerb).sort());
  });
});

describe('disk reclaim verbs (PAN-5846)', () => {
  afterEach(() => {
    callDashboardMock.mockReset();
    vi.restoreAllMocks();
  });

  async function runVerb(...args: string[]): Promise<string[]> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const program = new Command();
    program.exitOverride();
    registerResourceCommands(program);
    await program.parseAsync(['node', 'pan', 'resources', ...args]);
    return lines;
  }

  it('prune-volumes without --yes posts one preview and never executes', async () => {
    callDashboardMock.mockResolvedValueOnce(json(preview({
      title: 'Prune anonymous Docker volumes',
      confirmLabel: 'Prune anonymous volumes',
      items: [{ action: 'reclaim-docker-volumes', targetId: 'docker:volumes-anonymous', paneId: null, label: 'Docker anonymous volumes (3 volumes)', refusal: null, ramBytes: null, diskBytes: 1.9e9, lastActivity: null }],
      whatHappens: ['Runs: docker volume prune -f'],
      ramBytesFreed: 0,
      diskBytesFreed: 1.9e9,
    })));
    const lines = await runVerb('prune-volumes');

    expect(callDashboardMock).toHaveBeenCalledTimes(1);
    expect(callDashboardMock).toHaveBeenCalledWith('/api/resources/actions/preview', {
      method: 'POST',
      body: { items: [{ action: 'reclaim-docker-volumes' }] },
    });
    expect(lines).toContain('Frees 1.9 GB on disk');
    expect(lines.some((line) => line.startsWith('Nothing was changed.'))).toBe(true);
  });

  it('delete-venv <target> posts the target as given and never executes', async () => {
    callDashboardMock.mockResolvedValueOnce(json(preview({
      title: "Delete PAN-1's .venv",
      confirmLabel: 'Delete .venv',
      items: [{ action: 'reclaim-venv', targetId: 'venv:/w/feature-pan-1/.venv', paneId: null, label: 'PAN-1 .venv  (/w/feature-pan-1/.venv)', refusal: null, ramBytes: null, diskBytes: 1.1e9, lastActivity: null }],
      ramBytesFreed: 0,
      diskBytesFreed: 1.1e9,
    })));
    const lines = await runVerb('delete-venv', 'PAN-1');

    expect(callDashboardMock).toHaveBeenCalledTimes(1);
    expect(callDashboardMock).toHaveBeenCalledWith('/api/resources/actions/preview', {
      method: 'POST',
      body: { items: [{ action: 'reclaim-venv', target: 'PAN-1' }] },
    });
    expect(lines.some((line) => line.startsWith('Nothing was changed.'))).toBe(true);
  });

  it('clean-bun-cache posts one preview and never executes', async () => {
    callDashboardMock.mockResolvedValueOnce(json(preview({
      title: 'Clean the bun cache',
      confirmLabel: 'Clean bun cache',
      items: [{ action: 'reclaim-cache-bun', targetId: 'cache:bun', paneId: null, label: 'bun cache', refusal: null, ramBytes: null, diskBytes: 0.4e9, lastActivity: null }],
      ramBytesFreed: 0,
      diskBytesFreed: 0.4e9,
    })));
    const lines = await runVerb('clean-bun-cache');

    expect(callDashboardMock).toHaveBeenCalledTimes(1);
    expect(callDashboardMock).toHaveBeenCalledWith('/api/resources/actions/preview', {
      method: 'POST',
      body: { items: [{ action: 'reclaim-cache-bun' }] },
    });
    expect(lines).toContain('Frees 400 MB on disk');
  });
});
