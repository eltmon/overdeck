/**
 * PAN-6218 WI-5: the Bots page's client-side flows. One flow per row holds the progress of that
 * row's Connect, in a zustand store so it survives leaving and re-entering the page in the same
 * tab. The store also holds the open dialog, the page's live-region announcement, whether a relay
 * turn-on in this tab was refused for want of the add-on (D-5), and the `/bots?connect=` notice.
 *
 * Turning the public address on (D-8, D-9) runs Public MCP, then the relay, each only if it is
 * off, then polls the relay every 2 s until it is online, failing on state `error` or after 180 s.
 * A failure or a cancel rolls back only what this flow turned on, relay first. A flow never
 * leaves anything on the machine half-reported: `machineAfter` states what stays on.
 *
 * Every action takes an optional `deps` object (the real anywhereApi / connectMessage functions
 * by default) so tests pass fakes. The store holds no query client: `machineChanges` counts the
 * changes it made to Public MCP or the relay, and the page refreshes those queries when it moves.
 */
import { create } from 'zustand';

import { apiError, isOk, loadMcpRelay, saveMcpRelay, savePublicMcp, type ApiResult, type McpRelayStatus, type PublicMcpStatus } from '../Settings/anywhere/anywhereApi';
import { defaultBotName, type BotPlatform } from '../Settings/anywhere/botSnippets';
import { connectMessageFor, connectPlatformFor, writeClipboard } from '../Settings/anywhere/connectMessage';
import { rowForConnector, rowForSignIn, type BotConnection } from './botAttribution';
import { appName, BOT_ROW_KIND, connectAction, publicAddress, type MachineFacts } from './botModel';

export type FlowPhase = 'progress' | 'failed' | 'address' | 'prompt' | 'approved';
/** 0: Public MCP, 1: the relay, 2: the relay's certificate. */
export type FlowStep = 0 | 1 | 2;

export interface FlowExpect {
  kind: 'connector' | 'sign-in';
  /** `ConnectorRow.name` or `McpSignIn.clientName`. */
  name: string;
}

export interface Flow {
  phase: FlowPhase;
  step: FlowStep;
  /** Epoch ms. */
  startedAt: number;
  failedStep?: FlowStep;
  error?: string;
  /** What stays on after a failure (D-8). */
  machineAfter?: string;
  /** Whether the value reached the clipboard (D-13). */
  copied: boolean;
  /** The address (`address`) or the prompt (`prompt`). */
  value?: string;
  /** What this flow turned on, so a rollback turns off only that. */
  turnedOn: { publicMcp: boolean; relay: boolean };
  /** D-15a: the connection an approval waits for. */
  expect?: FlowExpect;
  /** Epoch ms of the approval. */
  decidedAt?: number;
}

export type BotDialogKind = 'consent' | 'sign-in' | 'get-address';

export interface BotsFlowDeps {
  savePublicMcp: (enabled: boolean) => Promise<ApiResult<PublicMcpStatus>>;
  saveMcpRelay: (enabled: boolean) => Promise<ApiResult<McpRelayStatus>>;
  loadMcpRelay: () => Promise<McpRelayStatus>;
  writeClipboard: (text: string) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultBotsFlowDeps: BotsFlowDeps = {
  savePublicMcp,
  saveMcpRelay: (enabled) => saveMcpRelay({ enabled }),
  loadMcpRelay,
  writeClipboard,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const RELAY_POLL_MS = 2_000;
export const RELAY_ONLINE_LIMIT_MS = 180_000;

export const STEP_ANNOUNCEMENTS: Record<FlowStep, string> = {
  0: 'Turning on Public MCP',
  1: 'Connecting to the overdeck.ai relay',
  2: "Getting a certificate for this machine's address",
};

export const MACHINE_AFTER = {
  closed: 'Overdeck turned Public MCP off again, so nothing on this machine is open.',
  wasOn: 'Public MCP was already on before, so it stays on.',
  stillOn: 'Public MCP is still on. Use Turn off in the status line.',
} as const;

export const COPY_FAILED = 'Could not copy automatically. Use Copy.';
export const DENIED_ANNOUNCEMENT = 'Denied. Nothing was granted.';
const FORBIDDEN_TEXT = 'Only a browser on this machine can turn this on.';
const TIMEOUT_TEXT = 'The address did not come online within 3 minutes.';
const RELAY_ERROR_TEXT = 'The overdeck.ai relay reported an error.';

export function connectedText(platform: BotPlatform): string {
  return `Connected. Try it: ask ${appName(platform)} to list your Overdeck conversations.`;
}

export interface BotsFlowState {
  flows: Partial<Record<BotPlatform, Flow>>;
  dialog: { platform: BotPlatform; kind: BotDialogKind } | null;
  announcement: string;
  /** Bumped with every announcement, so a repeated text is announced again. */
  announceId: number;
  addonRefused: boolean;
  linkNotice: string | null;
  /** Why the status line's Turn off failed, shown beside it; null after a success. */
  turnOffError: string | null;
  /** D-15: rows that just connected and show the "Connected. Try it" line until their next Connect. */
  connected: Partial<Record<BotPlatform, true>>;
  /** Bumped whenever this store changed Public MCP or the relay. */
  machineChanges: number;

  startConnect: (
    platform: BotPlatform,
    facts: MachineFacts,
    environment?: { label?: string; serverVersion?: string; npmVersion?: string } | null,
    deps?: BotsFlowDeps,
  ) => Promise<void>;
  turnOnAndConnect: (platform: BotPlatform, facts: MachineFacts, deps?: BotsFlowDeps) => Promise<void>;
  retry: (platform: BotPlatform, facts: MachineFacts, deps?: BotsFlowDeps) => Promise<void>;
  cancel: (platform: BotPlatform, opts: { otherActive: boolean; signInsActive: boolean }, deps?: BotsFlowDeps) => Promise<void>;
  turnOffAddress: (deps?: BotsFlowDeps) => Promise<void>;
  /** `at` is the decision time; the row stamps it before sending the decision (D-15a). */
  markDecided: (platform: BotPlatform, decision: 'approve' | 'deny', expect: FlowExpect, at?: number) => void;
  finishIfConnected: (platform: BotPlatform, allConnections: readonly BotConnection[]) => void;
  finishFlow: (platform: BotPlatform) => void;
  closeDialog: () => void;
  setLinkNotice: (notice: string | null) => void;
  announce: (text: string) => void;
}

/** A turn-on in flight. A cancel marks it, and says whether what it turns on must be undone. */
interface Run {
  cancelled: boolean;
  rollbackOnCancel: boolean;
}

const runs = new Map<BotPlatform, Run>();

function refusalText(result: ApiResult<unknown>): string {
  const body = result.body as { message?: unknown } | null;
  if (typeof body?.message === 'string') return body.message;
  if (result.status === 403) return FORBIDDEN_TEXT;
  return apiError(result);
}

/** `isOk` as a plain boolean: as a type guard it narrows a failed `ApiResult<unknown>` to never. */
function succeeded(result: ApiResult<unknown>): boolean {
  return isOk(result);
}

function thrownText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function save(fn: (enabled: boolean) => Promise<ApiResult<unknown>>, enabled: boolean): Promise<ApiResult<unknown>> {
  try {
    return await fn(enabled);
  } catch (error) {
    return { status: 0, body: { message: thrownText(error) } };
  }
}

/** Another row is turning on or waiting with its address copied (D-10). */
export function otherRowActive(flows: Partial<Record<BotPlatform, Flow>>, platform: BotPlatform): boolean {
  return Object.entries(flows).some(([row, flow]) => row !== platform && (flow?.phase === 'progress' || flow?.phase === 'address'));
}

function connectionName(connection: BotConnection): string {
  return connection.kind === 'connector' ? connection.row.name : connection.row.clientName;
}

function connectionRow(connection: BotConnection): BotPlatform {
  return connection.kind === 'connector' ? rowForConnector(connection.row) : rowForSignIn(connection.row);
}

export const useBotsFlowStore = create<BotsFlowState>((set, get) => {
  function setFlow(platform: BotPlatform, flow: Flow | undefined): void {
    set((state) => {
      const flows = { ...state.flows };
      if (flow) flows[platform] = flow;
      else delete flows[platform];
      return { flows };
    });
  }

  function patchFlow(platform: BotPlatform, patch: Partial<Flow>): void {
    const flow = get().flows[platform];
    if (flow) setFlow(platform, { ...flow, ...patch });
  }

  function announce(text: string): void {
    set((state) => ({ announcement: text, announceId: state.announceId + 1 }));
  }

  function clearConnected(platform: BotPlatform): void {
    if (!get().connected[platform]) return;
    set((state) => {
      const connected = { ...state.connected };
      delete connected[platform];
      return { connected };
    });
  }

  function machineChanged(): void {
    set((state) => ({ machineChanges: state.machineChanges + 1 }));
  }

  /** Turns off what `turnedOn` names, relay first; true when Public MCP ended off (or was never this flow's). */
  async function rollBack(turnedOn: Flow['turnedOn'], deps: BotsFlowDeps): Promise<boolean> {
    if (turnedOn.relay) await save(deps.saveMcpRelay, false);
    let publicMcpOff = true;
    if (turnedOn.publicMcp) publicMcpOff = succeeded(await save(deps.savePublicMcp, false));
    if (turnedOn.relay || turnedOn.publicMcp) machineChanged();
    return publicMcpOff;
  }

  async function fail(platform: BotPlatform, step: FlowStep, error: string, publicMcpWasOn: boolean, deps: BotsFlowDeps): Promise<void> {
    runs.delete(platform);
    const turnedOn = get().flows[platform]?.turnedOn ?? { publicMcp: false, relay: false };
    const publicMcpOff = await rollBack(turnedOn, deps);
    let machineAfter: string = MACHINE_AFTER.closed;
    if (!publicMcpOff) machineAfter = MACHINE_AFTER.stillOn;
    else if (publicMcpWasOn) machineAfter = MACHINE_AFTER.wasOn;
    patchFlow(platform, { phase: 'failed', failedStep: step, error, machineAfter, turnedOn: { publicMcp: !publicMcpOff && turnedOn.publicMcp, relay: false } });
    announce(`${STEP_ANNOUNCEMENTS[step]} failed: ${error} ${machineAfter}`);
  }

  async function copyAddress(platform: BotPlatform, url: string, deps: BotsFlowDeps, startedAt: number, turnedOn: Flow['turnedOn']): Promise<void> {
    const copied = await deps.writeClipboard(url);
    setFlow(platform, { phase: 'address', step: 2, startedAt, copied, value: url, turnedOn });
    announce(copied ? `The address is on your clipboard. Waiting for ${appName(platform)} to sign in.` : COPY_FAILED);
  }

  const turnOnAndConnect: BotsFlowState['turnOnAndConnect'] = async (platform, facts, deps = defaultBotsFlowDeps) => {
    set({ dialog: null });
    const previous = runs.get(platform);
    if (previous) previous.cancelled = true;
    const run: Run = { cancelled: false, rollbackOnCancel: false };
    runs.set(platform, run);
    const startedAt = deps.now();
    // A retry after a failed rollback still owns what the failed attempt left on.
    const prior = get().flows[platform];
    const turnedOn = prior?.phase === 'failed' ? { ...prior.turnedOn } : { publicMcp: false, relay: false };
    const publicMcpWasOn = facts.publicMcp?.enabled === true && !turnedOn.publicMcp;
    setFlow(platform, { phase: 'progress', step: 0, startedAt, copied: false, turnedOn: { ...turnedOn } });
    clearConnected(platform);

    /** After a save that turned something on: undo it if a cancel asked for a rollback meanwhile. */
    async function cancelledAfter(what: keyof Flow['turnedOn']): Promise<boolean> {
      if (!run.cancelled) return false;
      if (run.rollbackOnCancel) await rollBack({ publicMcp: what === 'publicMcp', relay: what === 'relay' }, deps);
      return true;
    }

    // Step 0: Public MCP, only if it is off.
    announce(STEP_ANNOUNCEMENTS[0]);
    if (facts.publicMcp?.enabled !== true) {
      const result = await save(deps.savePublicMcp, true);
      if (run.cancelled) {
        if (succeeded(result)) await cancelledAfter('publicMcp');
        return;
      }
      if (!succeeded(result)) return fail(platform, 0, refusalText(result), publicMcpWasOn, deps);
      turnedOn.publicMcp = true;
      patchFlow(platform, { turnedOn: { ...turnedOn } });
      machineChanged();
    }

    // Step 1: the relay, only if it is off.
    patchFlow(platform, { step: 1 });
    announce(STEP_ANNOUNCEMENTS[1]);
    if (facts.relay?.enabled !== true) {
      const result = await save(deps.saveMcpRelay, true);
      if (run.cancelled) {
        if (succeeded(result)) await cancelledAfter('relay');
        return;
      }
      if (!succeeded(result)) {
        if ((result.body as { error?: unknown } | null)?.error === 'relay_addon_required') set({ addonRefused: true });
        return fail(platform, 1, refusalText(result), publicMcpWasOn, deps);
      }
      turnedOn.relay = true;
      patchFlow(platform, { turnedOn: { ...turnedOn } });
      machineChanged();
    }

    // Wait for the relay to come online (D-9).
    const deadline = deps.now() + RELAY_ONLINE_LIMIT_MS;
    let step: FlowStep = 1;
    for (;;) {
      let relay: McpRelayStatus | null = null;
      try {
        relay = await deps.loadMcpRelay();
      } catch {
        relay = null; // A failed poll is retried until the limit.
      }
      if (run.cancelled) return;
      if (relay?.state === 'online' && relay.url) {
        runs.delete(platform);
        machineChanged();
        return copyAddress(platform, relay.url, deps, startedAt, { ...turnedOn });
      }
      if (relay?.state === 'error') return fail(platform, step, relay.error ?? RELAY_ERROR_TEXT, publicMcpWasOn, deps);
      if (relay?.state === 'certificate' && step < 2) {
        step = 2;
        patchFlow(platform, { step });
        announce(STEP_ANNOUNCEMENTS[2]);
      }
      if (deps.now() >= deadline) return fail(platform, step, TIMEOUT_TEXT, publicMcpWasOn, deps);
      await deps.sleep(RELAY_POLL_MS);
      if (run.cancelled) return;
    }
  };

  return {
    flows: {},
    dialog: null,
    announcement: '',
    announceId: 0,
    addonRefused: false,
    linkNotice: null,
    turnOffError: null,
    connected: {},
    machineChanges: 0,

    startConnect: async (platform, facts, environment = null, deps = defaultBotsFlowDeps) => {
      clearConnected(platform);
      const { action } = connectAction(platform, facts);
      if (action !== 'connect') {
        set({ dialog: { platform, kind: action } });
        return;
      }
      if (BOT_ROW_KIND[platform] === 'shell') {
        // D-1: the stringless message; no pairing code is minted.
        const message = connectMessageFor({ platform: connectPlatformFor(platform), botName: defaultBotName(platform), environment });
        const copied = await deps.writeClipboard(message);
        setFlow(platform, { phase: 'prompt', step: 0, startedAt: deps.now(), copied, value: message, turnedOn: { publicMcp: false, relay: false } });
        announce(copied ? 'The prompt is on your clipboard.' : COPY_FAILED);
        return;
      }
      const address = publicAddress(facts, platform);
      if (address) {
        await copyAddress(platform, address.url, deps, deps.now(), { publicMcp: false, relay: false });
        return;
      }
      set({ dialog: { platform, kind: 'consent' } });
    },

    turnOnAndConnect,

    retry: (platform, facts, deps) => turnOnAndConnect(platform, facts, deps),

    cancel: async (platform, opts, deps = defaultBotsFlowDeps) => {
      const flow = get().flows[platform];
      if (!flow) return;
      setFlow(platform, undefined);
      if (flow.phase !== 'progress') return; // D-10: the address stays on.
      const rollback = !opts.otherActive && !opts.signInsActive;
      const run = runs.get(platform);
      if (run) {
        run.cancelled = true;
        run.rollbackOnCancel = rollback;
        runs.delete(platform);
      }
      if (rollback) await rollBack(flow.turnedOn, deps);
      announce('Cancelled.');
    },

    turnOffAddress: async (deps = defaultBotsFlowDeps) => {
      set({ turnOffError: null });
      const relay = await save(deps.saveMcpRelay, false);
      const publicMcp = await save(deps.savePublicMcp, false);
      machineChanged();
      let failure: string | null = null;
      if (!succeeded(relay)) failure = refusalText(relay);
      else if (!succeeded(publicMcp)) failure = refusalText(publicMcp);
      set({ turnOffError: failure });
      announce(failure ?? 'Public address off.');
    },

    markDecided: (platform, decision, expect, at = Date.now()) => {
      // A turn-on still running in this row keeps its flow: replacing it would lose what the
      // run turned on, and with it the rollback if the run then fails.
      if (get().flows[platform]?.phase === 'progress') {
        announce(decision === 'deny' ? DENIED_ANNOUNCEMENT : 'Approved.');
        return;
      }
      if (decision === 'deny') {
        setFlow(platform, undefined);
        announce(DENIED_ANNOUNCEMENT);
        return;
      }
      const flow = get().flows[platform];
      setFlow(platform, {
        ...(flow ?? { step: 0, startedAt: at, copied: false, turnedOn: { publicMcp: false, relay: false } }),
        phase: 'approved',
        expect,
        decidedAt: at,
      });
      announce('Approved.');
    },

    finishIfConnected: (platform, allConnections) => {
      const flow = get().flows[platform];
      if (!flow) return;
      const after = (connection: BotConnection, since: number) => Date.parse(connection.row.createdAt) >= since;
      let done = false;
      if (flow.phase === 'approved' && flow.expect && flow.decidedAt !== undefined) {
        const { expect, decidedAt } = flow;
        done = allConnections.some((connection) => connection.kind === expect.kind && connectionName(connection) === expect.name && after(connection, decidedAt));
      } else if (flow.phase === 'address' || flow.phase === 'prompt') {
        done = allConnections.some((connection) => connectionRow(connection) === platform && after(connection, flow.startedAt));
      }
      if (done) get().finishFlow(platform);
    },

    finishFlow: (platform) => {
      setFlow(platform, undefined);
      set((state) => ({ connected: { ...state.connected, [platform]: true } }));
      announce(connectedText(platform));
    },

    closeDialog: () => set({ dialog: null }),
    setLinkNotice: (linkNotice) => set({ linkNotice }),
    announce,
  };
});

export function _resetBotsFlowStoreForTests(): void {
  for (const run of runs.values()) run.cancelled = true;
  runs.clear();
  useBotsFlowStore.setState({
    flows: {},
    dialog: null,
    announcement: '',
    announceId: 0,
    addonRefused: false,
    linkNotice: null,
    turnOffError: null,
    connected: {},
    machineChanges: 0,
  });
}
