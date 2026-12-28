import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usersHomeInUse } from '../../../helpers/users-home.js';
import {
  reconcileIdleWorkspaceStacks,
  __resetIdleStackReaperState,
  type IdleStackReaperDeps,
} from '../../../../src/lib/cloister/idle-stack-reaper.js';

// PAN-1817: the reaper stops the server+frontend UI containers of a workspace
// once its agent has been idle (no agent, no tmux for the issue) past the grace
// window. These tests lock the policy: never reap an active workspace, honor the
// grace window, and only stop the matched UI containers.

const SERVER = (id: string) => `overdeck-feature-${id}-server-1`;
const FRONTEND = (id: string) => `overdeck-feature-${id}-frontend-1`;

function makeDeps(over: Partial<IdleStackReaperDeps> & {
  containers?: string[];
  composeContainers?: { name: string; composeProject?: string }[];
  sessions?: string[] | null;
}): { deps: Partial<IdleStackReaperDeps>; stopped: string[][] } {
  const stopped: string[][] = [];
  const deps: Partial<IdleStackReaperDeps> = {
    listContainerNames: async () => over.containers ?? [],
    listComposeContainers: async () => over.composeContainers ?? [],
    listLiveAgentIds: async () => over.sessions ?? [],
    stopContainers: async (names) => { stopped.push(names); },
    now: over.now ?? (() => 1_000_000),
    graceMs: over.graceMs ?? 10_000,
    isProtected: over.isProtected ?? (async () => false),
  };
  return { deps, stopped };
}

describe('reconcileIdleWorkspaceStacks (PAN-1817)', () => {
  beforeEach(() => { __resetIdleStackReaperState(); delete process.env.OVERDECK_DISABLE_STACK_REAPER; delete process.env.OVERDECK_NO_RESUME; });
  afterEach(() => { vi.restoreAllMocks(); delete process.env.OVERDECK_DISABLE_STACK_REAPER; delete process.env.OVERDECK_NO_RESUME; });

  it('does NOT reap on the first observation — it starts the grace clock', async () => {
    const { deps, stopped } = makeDeps({
      containers: [SERVER('pan-9001'), FRONTEND('pan-9001')],
      sessions: [],
      now: () => 1_000_000,
    });
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('reaps the server+frontend after the grace window elapses', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [SERVER('pan-9002'), FRONTEND('pan-9002')],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    // Cycle 1: starts the clock, no reap.
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
    // Cycle 2: grace elapsed → reap both UI containers.
    nowMs += 11_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('PAN-9002');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].sort()).toEqual([FRONTEND('pan-9002'), SERVER('pan-9002')].sort());
  });

  it('NEVER reaps a workspace with a live agent pane for the issue', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [SERVER('pan-9003'), FRONTEND('pan-9003')],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => ['agent-pan-9003-review'], // active review convoy
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    nowMs += 60_000; // well past grace
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('resets the grace clock if the workspace becomes active again before reaping', async () => {
    let nowMs = 1_000_000;
    let sessions: string[] = [];
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [SERVER('pan-9004')],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => sessions,
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    await reconcileIdleWorkspaceStacks(deps);   // clock starts
    sessions = ['agent-pan-9004'];              // agent comes back
    nowMs += 20_000;
    await reconcileIdleWorkspaceStacks(deps);   // active → clock cleared
    sessions = [];                              // idle again
    nowMs += 5_000;
    await reconcileIdleWorkspaceStacks(deps);   // clock restarts, within grace
    expect(stopped).toEqual([]);
  });

  it('honors the OVERDECK_DISABLE_STACK_REAPER kill switch', async () => {
    process.env.OVERDECK_DISABLE_STACK_REAPER = '1';
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [SERVER('pan-9005')],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
    };
    nowMs += 100;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('ignores non-UI containers (dev, init) and unrelated names', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [
        `overdeck-feature-pan-9006-dev-1`,   // attach container — never reaped
        `overdeck-feature-pan-9006-init-1`,
        `some-unrelated-container`,
      ],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
    };
    await reconcileIdleWorkspaceStacks(deps);
    nowMs += 10;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toEqual([]);
    expect(stopped).toEqual([]);
  });

  // PAN-3049: UI_CONTAINER_RE must match any declared compose-project prefix
  // (e.g. myn-), not just the overdeck- fallback.
  it('reaps a myn-feature- UI stack after the grace window elapses', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => ['myn-feature-min-901-server-1', 'myn-feature-min-901-frontend-1'],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // clock starts
    nowMs += 11_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('MIN-901');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].sort()).toEqual(['myn-feature-min-901-frontend-1', 'myn-feature-min-901-server-1'].sort());
  });

  it('never reaps a myn-feature- dev container — DEV_CONTAINER_RE still protects it', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [
        'myn-feature-min-901-dev-1',
        'myn-feature-min-901-server-1',
        'myn-feature-min-901-frontend-1',
      ],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    await reconcileIdleWorkspaceStacks(deps);
    nowMs += 11_000;
    await reconcileIdleWorkspaceStacks(deps);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).not.toContain('myn-feature-min-901-dev-1');
    expect(stopped[0].sort()).toEqual(['myn-feature-min-901-frontend-1', 'myn-feature-min-901-server-1'].sort());
  });

  // PAN-3049 review fix: the prefix must be unconstrained — not just "no
  // prefix or exactly one alphanumeric segment" — so a multi-segment
  // (hyphenated) declared project name is still matched. Exact reproduction
  // from review: my-company-feature-min-901-server-1 was previously invisible.
  it('reaps UI containers under a multi-segment, hyphenated compose project prefix', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [
        'my-company-feature-min-901-server-1',
        'my-company-feature-min-901-frontend-1',
      ],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // clock starts
    nowMs += 11_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('MIN-901');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].sort()).toEqual(
      ['my-company-feature-min-901-frontend-1', 'my-company-feature-min-901-server-1'].sort(),
    );
  });

  it('reaps UI containers under an underscore-containing compose project prefix', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [
        'my_company-feature-min-901-server-1',
        'my_company-feature-min-901-frontend-1',
      ],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected: async () => false,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // clock starts
    nowMs += 11_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('MIN-901');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].sort()).toEqual(
      ['my_company-feature-min-901-frontend-1', 'my_company-feature-min-901-server-1'].sort(),
    );
  });
});

describe('reconcileIdleWorkspaceStacks — full-stack tier (2026-07-25 container leak)', () => {
  beforeEach(() => { __resetIdleStackReaperState(); delete process.env.OVERDECK_DISABLE_STACK_REAPER; });
  afterEach(() => { vi.restoreAllMocks(); delete process.env.OVERDECK_DISABLE_STACK_REAPER; });

  const MYN = (project: string, svc: string) => `${project}-${svc}-1`;

  it('starts the full-tier grace clock on first observation — no stop', async () => {
    const stopped: string[][] = [];
    const project = 'myn-feature-min-898';
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [
        { name: MYN(project, 'fe'), composeProject: project },
        { name: MYN(project, 'postgres'), composeProject: project },
      ],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => 1_000_000,
      graceMs: 1,
      isProtected: async () => false,
      fullStackGraceMs: 10_000,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('stops every service except the dev attach target after the full grace window', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const project = 'myn-feature-min-898';
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [
        { name: MYN(project, 'fe'), composeProject: project },
        { name: MYN(project, 'api'), composeProject: project },
        { name: MYN(project, 'postgres'), composeProject: project },
        { name: MYN(project, 'redis'), composeProject: project },
        { name: MYN(project, 'dev'), composeProject: project },
      ],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
      fullStackGraceMs: 10_000,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // clock starts
    nowMs += 11_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('MIN-898');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].sort()).toEqual([
      MYN(project, 'fe'), MYN(project, 'api'), MYN(project, 'postgres'), MYN(project, 'redis'),
    ].sort());
  });

  it('NEVER full-reaps a project with a live agent pane for the issue', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const project = 'myn-feature-min-898';
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [{ name: MYN(project, 'fe'), composeProject: project }],
      listLiveAgentIds: async () => ['agent-min-898-review'],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
      fullStackGraceMs: 10_000,
    };
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    nowMs += 60_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('ignores containers without compose labels and non-feature project names', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [
        { name: 'myn-feature-min-899-fe-1' }, // no label — not matched
        { name: 'traefik', composeProject: 'overdeck-traefik' },
        { name: 'myn-main-fe-1', composeProject: 'myn-main' }, // not a feature stack
      ],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
      fullStackGraceMs: 10_000,
    };
    await reconcileIdleWorkspaceStacks(deps);
    nowMs += 60_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('does nothing when only the dev container remains', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const project = 'myn-feature-min-900';
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [{ name: MYN(project, 'dev'), composeProject: project }],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      isProtected: async () => false,
      fullStackGraceMs: 10_000,
    };
    await reconcileIdleWorkspaceStacks(deps);
    nowMs += 60_000;
    const actions = await reconcileIdleWorkspaceStacks(deps);
    expect(actions).toEqual([]);
    expect(stopped).toEqual([]);
  });

  // PAN-5250 FR-14: a pin, an open browser, an exec session or an unreadable
  // container holds the old reaper too.
  it('stops nothing for a protected workspace and restarts the grace clock', async () => {
    let nowMs = 1_000_000;
    let protectedNow = true;
    const stopped: string[][] = [];
    const isProtected = vi.fn(async (_issueLower: string, _names: string[]) => protectedNow);
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [SERVER('pan-9050'), FRONTEND('pan-9050')],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 10_000,
      isProtected,
    };
    await reconcileIdleWorkspaceStacks(deps); // starts the clock
    nowMs += 11_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // past grace, but protected
    expect(stopped).toEqual([]);
    expect(isProtected).toHaveBeenCalledWith('pan-9050', [SERVER('pan-9050'), FRONTEND('pan-9050')]);

    protectedNow = false;
    nowMs += 1_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // clock restarted: no reap yet
    nowMs += 5_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]); // still within the new grace
    nowMs += 6_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toHaveLength(1); // full grace again
    expect(stopped).toHaveLength(1);
  });

  it('asks the protection check about the full-stack tier targets too', async () => {
    let nowMs = 1_000_000;
    const stopped: string[][] = [];
    const project = 'myn-feature-pan-9051';
    const isProtected = vi.fn(async () => true);
    const deps: Partial<IdleStackReaperDeps> = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [
        { name: `${project}-api-1`, composeProject: project },
        { name: `${project}-dev-1`, composeProject: project },
      ],
      listLiveAgentIds: async () => [],
      stopContainers: async (names) => { stopped.push(names); },
      now: () => nowMs,
      graceMs: 1,
      fullStackGraceMs: 10_000,
      isProtected,
    };
    await reconcileIdleWorkspaceStacks(deps);
    nowMs += 11_000;
    expect(await reconcileIdleWorkspaceStacks(deps)).toEqual([]);
    expect(stopped).toEqual([]);
    expect(isProtected).toHaveBeenCalledWith('pan-9051', [`${project}-api-1`]);
  });
});

it('never stops the stack of an issue of another dashboard, whose agents it cannot see (PAN-7850)', async () => {
  __resetIdleStackReaperState();
  let nowMs = 1_000_000;
  const { deps, stopped } = makeDeps({
    containers: [SERVER('pan-9100'), FRONTEND('pan-9100')],
    composeContainers: [{ name: 'myn-feature-min-9101-postgres-1', composeProject: 'myn-feature-min-9101' }],
    now: () => nowMs,
  });
  const restore = usersHomeInUse();
  try {
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(await reconcileIdleWorkspaceStacks({ ...deps, fullStackGraceMs: 10_000 })).toEqual([]);
      nowMs += 60_000;
    }
    expect(stopped).toEqual([]);
  } finally {
    restore();
  }
});
