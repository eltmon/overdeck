/**
 * Reap idle restored shell panes in Herdr workspaces (PAN-4582 W6, PAN-5842).
 *
 * After a Herdr session restore, agent panes come back as plain shells: no
 * tokens at all (a restore drops pane and workspace tokens, #4096), never
 * detected, and their foreground process is back at its prompt. Nothing else
 * closes them, so they accumulate across restores.
 *
 * A candidate is closed only once it has been SEEN TWICE across sweeps — a
 * pane mid-launch looks identical to a residue shell for the few seconds
 * before Overdeck stamps its tokens, and a single sweep cannot tell the
 * difference. A pane whose shell has a child process is never a candidate.
 *
 * Two rules decide the candidates:
 * - A restored bare pane (no tokens, its shell started within
 *   RESTORE_WINDOW_MS of the Herdr server, no children; see
 *   herdr-pane-shell.ts) is closed in ANY workspace. A workspace whose every
 *   pane is a restored bare pane closes whole.
 * - Any other residue pane is closed only in an owned workspace (one with an
 *   `issue` token), and a workspace's last pane is kept as its root shell,
 *   since closing it would close the workspace.
 */
import { emitActivityEntry } from '../activity-logger.js';
import { logDeaconEvent } from '../persistent-logger.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';
import { getHerdrApiClient, type HerdrApiClient } from '../terminal-backends/herdr-api.js';
import { AGENT_ID_TOKEN } from '../terminal-backends/herdr.js';
import { paneProcessLiveness } from '../terminal-backends/herdr-pane-process.js';
import { readPaneShellOrigin, type PaneShellOrigin } from '../terminal-backends/herdr-pane-shell.js';
import { hostTerminalBackendName, probeHerdrAvailability } from '../terminal-backends/select.js';
import type { HerdrWorkspaceInfo } from '../terminal-backends/herdr-workspaces.js';

/** One pane as the reaper sees it. */
export interface ResiduePaneView {
  readonly paneId: string;
  readonly terminalId: string;
  readonly workspaceId: string;
  readonly hasAgentId: boolean;
  readonly detected: boolean;
  readonly process: 'running' | 'exited' | 'indeterminate';
  /** No tokens at all and no detected agent: what a Herdr restore leaves (PAN-5842). */
  readonly bare: boolean;
  /** From readPaneShellOrigin; null when unknown or not probed. */
  readonly restored: boolean | null;
  readonly hasChildren: boolean | null;
}

export interface ResidueSelection {
  /** Panes to close now. */
  readonly close: readonly ResiduePaneView[];
  /** Candidate keys (`paneId|terminalId`) to remember for the next sweep. */
  readonly sighted: ReadonlySet<string>;
}

function residueKey(pane: Pick<ResiduePaneView, 'paneId' | 'terminalId'>): string {
  return `${pane.paneId}|${pane.terminalId}`;
}

/** An idle shell with no Overdeck agent and no child process. */
export function isResiduePane(pane: ResiduePaneView): boolean {
  return !pane.hasAgentId && !pane.detected && pane.process === 'exited' && pane.hasChildren !== true;
}

/** A restored dead shell: closed in any workspace, its workspace's last pane included (PAN-5842). */
export function isRestoredResidue(pane: ResiduePaneView): boolean {
  return isResiduePane(pane) && pane.bare && pane.restored === true && pane.hasChildren === false;
}

/**
 * Pure selection: deterministic and side-effect-free so the close set can be
 * unit-tested. Restored bare panes are candidates in any workspace; other
 * residue only in an owned workspace.
 */
export function selectHerdrResiduePanes(input: {
  readonly ownedWorkspaceIds: ReadonlySet<string>;
  readonly panes: readonly ResiduePaneView[];
  readonly previous: ReadonlySet<string>;
}): ResidueSelection {
  const byWorkspace = new Map<string, ResiduePaneView[]>();
  for (const pane of input.panes) {
    const list = byWorkspace.get(pane.workspaceId);
    if (list) list.push(pane);
    else byWorkspace.set(pane.workspaceId, [pane]);
  }

  const candidates: ResiduePaneView[] = [];
  for (const [workspaceId, panes] of byWorkspace) {
    const owned = input.ownedWorkspaceIds.has(workspaceId);
    const residue = panes.filter((pane) => isRestoredResidue(pane) || (owned && isResiduePane(pane)));
    if (residue.length < panes.length || residue.every(isRestoredResidue)) {
      // Live panes keep the workspace open; a workspace of restored dead shells closes whole.
      candidates.push(...residue);
      continue;
    }
    // Every pane is residue and one was opened after the restore: keep it as the root shell.
    const keep = residue.find((pane) => !isRestoredResidue(pane));
    candidates.push(...residue.filter((pane) => pane !== keep));
  }

  const sighted = new Set(candidates.map(residueKey));
  const close = candidates.filter((pane) => input.previous.has(residueKey(pane)));
  return { close, sighted };
}

export interface HerdrResidueReapDeps {
  readonly isPaused?: () => boolean;
  /** Null on a tmux host or when Herdr is unavailable. */
  readonly herdrApi?: () => Promise<HerdrApiClient | null>;
  readonly processLiveness?: (paneId: string, api: HerdrApiClient) => Promise<'running' | 'exited' | 'indeterminate'>;
  readonly readOrigin?: (paneId: string, api: HerdrApiClient) => Promise<PaneShellOrigin>;
}

async function defaultHerdrApi(): Promise<HerdrApiClient | null> {
  if ((await hostTerminalBackendName()) !== 'herdr') return null;
  if (!(await probeHerdrAvailability()).available) return null;
  return getHerdrApiClient();
}

let previousSightings = new Set<string>();

/**
 * PAN-5842 D8: after a sweep first sights a restored pane, one confirm sweep
 * runs this long after it, so restored shells close about a minute after the
 * sweep that found them instead of at the next 10-minute sweep.
 */
export const RESTORED_CONFIRM_DELAY_MS = 60_000;
let confirmTimer: ReturnType<typeof setTimeout> | null = null;
let sweeping = false;

/**
 * Sweep Herdr workspaces for residue panes and close the ones
 * sighted on a prior sweep too. Returns a human-readable action string per
 * closed pane, for the patrol log. Honors the global deacon pause. Any
 * thrown Herdr error returns `[]` and leaves the previous sighting set
 * unchanged, so a transient outage never skips a pane's second sighting. A
 * call made while another sweep runs returns `[]` at once.
 */
export async function reapHerdrResiduePanes(deps: HerdrResidueReapDeps = {}): Promise<string[]> {
  const isPaused = deps.isPaused ?? isDeaconGloballyPaused;
  if (isPaused()) return [];
  if (sweeping) return [];
  sweeping = true;
  try {
    return await sweep(deps);
  } finally {
    sweeping = false;
  }
}

async function sweep(deps: HerdrResidueReapDeps): Promise<string[]> {
  const api = await (deps.herdrApi ?? defaultHerdrApi)();
  if (!api) return [];

  const processLiveness = deps.processLiveness ?? paneProcessLiveness;
  const readOrigin = deps.readOrigin ?? ((paneId: string, client: HerdrApiClient) => readPaneShellOrigin(paneId, client));

  try {
    const [workspaceList, snapshot] = await Promise.all([
      api.call<{ workspaces?: HerdrWorkspaceInfo[] }>('workspace.list', {}),
      api.call<{ snapshot?: { panes?: ResidueRawPane[] } }>('session.snapshot', {}),
    ]);

    const ownedWorkspaceIds = new Set(
      (workspaceList.workspaces ?? [])
        .filter((workspace) => Boolean(workspace.tokens?.issue))
        .map((workspace) => workspace.workspace_id),
    );

    const views: ResiduePaneView[] = [];
    for (const pane of snapshot.snapshot?.panes ?? []) {
      const owned = ownedWorkspaceIds.has(pane.workspace_id);
      const hasAgentId = Boolean(pane.tokens?.[AGENT_ID_TOKEN]);
      const detected = Boolean(pane.agent);
      const bare = !detected && Object.keys(pane.tokens ?? {}).length === 0;
      // Probe only what can become a candidate: an owned workspace's panes, or a bare pane anywhere.
      const probe = !hasAgentId && !detected && (owned || bare);
      const process = probe ? await processLiveness(pane.pane_id, api) : (hasAgentId || detected ? 'running' : 'indeterminate');
      const origin: PaneShellOrigin = probe && process === 'exited'
        ? await readOrigin(pane.pane_id, api)
        : { restored: null, hasChildren: null };
      views.push({ paneId: pane.pane_id, terminalId: pane.terminal_id, workspaceId: pane.workspace_id, hasAgentId, detected, process, bare, ...origin });
    }

    const { close, sighted } = selectHerdrResiduePanes({ ownedWorkspaceIds, panes: views, previous: previousSightings });

    const closedKeys = new Set<string>();
    const actions: string[] = [];
    for (const pane of close) {
      try {
        await api.call('pane.close', { pane_id: pane.paneId });
      } catch {
        continue; // a failed close is skipped and not reported
      }
      closedKeys.add(residueKey(pane));
      const kind = isRestoredResidue(pane) ? 'restored shell' : 'idle shell';
      actions.push(`closed ${kind} pane ${pane.paneId} in workspace ${pane.workspaceId}`);
    }

    const before = previousSightings;
    previousSightings = new Set([...sighted].filter((key) => !closedKeys.has(key)));
    // Only a FIRST sighting arms the confirm sweep, so a pane whose close keeps failing never re-arms it.
    const firstRestoredSighting = views.some((view) => isRestoredResidue(view)
      && !before.has(residueKey(view)) && previousSightings.has(residueKey(view)));
    if (firstRestoredSighting && confirmTimer === null) {
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        void reapHerdrResiduePanes(deps);
      }, RESTORED_CONFIRM_DELAY_MS);
      confirmTimer.unref?.();
    }

    if (actions.length > 0) {
      logDeaconEvent(`[herdr-residue-reaper] ${actions.join('; ')}`);
      emitActivityEntry({ source: 'cloister', level: 'warn', audience: 'diagnostic', message: `Deacon closed ${actions.length} idle Herdr shell pane(s)` });
    }
    return actions;
  } catch {
    return [];
  }
}

/** A pane as `session.snapshot` reports it — the fields this module reads. */
interface ResidueRawPane {
  readonly pane_id: string;
  readonly terminal_id: string;
  readonly workspace_id: string;
  readonly agent?: string | null;
  readonly tokens?: Record<string, string>;
}

/** Test seam: no production caller (PAN-3958 CH-8). */
export function _resetHerdrResidueSightingsForTests(): void {
  previousSightings = new Set();
  if (confirmTimer !== null) clearTimeout(confirmTimer);
  confirmTimer = null;
  sweeping = false;
}
