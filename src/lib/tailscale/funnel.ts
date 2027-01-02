/**
 * Opens and closes the public address on port 8443 for hosted bots and for triggers (PAN-8471).
 *
 * Both share the port, so this module is the only one that reads and changes it. A surface is a list of mounts, which
 * are paths of the address. Ours is a mount of a list that proxies the same path of this dashboard; everything else on
 * the port is foreign. Tailscale allows Funnel for a whole port, so opening beside a foreign handler would publish
 * that one too: it is refused, and a foreign handler is never changed.
 *
 * No function throws for a Tailscale failure. One open or close runs at a time. A caller invalidates its
 * trusted-origins cache afterwards, and applies the relay config for bots; `src/lib` never imports server code.
 */
import { savePublicMcpEnabled } from '../mcp/public-mcp-write.js';
import { isPublicMcpEnabled, isPublicMcpRelayEnabled, PUBLIC_MCP_MOUNTS } from '../mcp/public-mcp.js';
import { addSavedTrustedOrigin, type AddOriginResult } from '../remote-access/trusted-origins.js';
import { funnelMountArgs, funnelMountOffArgs, TRIGGER_FUNNEL_PORT, TRIGGER_MOUNTS, triggerDashboardPort } from '../triggers/setup.js';
import { runTailscale, TAILSCALE_WRITE_TIMEOUT_MS, type TailscaleCli, type TailscaleRunResult } from './cli.js';
import { ACCESS_DENIED_PATTERN } from './login.js';
import { isOldServeVersion, TAILSCALE_ADMIN_DNS_URL } from './serve.js';
import { invalidateTailscaleStateCache, readTailscaleState, type TailscaleState } from './state.js';

export type FunnelSurface = 'bots' | 'triggers';
export type FunnelFailureReason =
  | 'not-running'
  | 'https-disabled'
  | 'funnel-disabled'
  | 'foreign-handler'
  | 'old-version'
  | 'access-denied'
  | 'unreadable'
  | 'failed';

export interface FunnelStatus {
  /** The MagicDNS name of this computer. */
  host: string | null;
  surfaces: Record<FunnelSurface, 'open' | 'partly' | 'closed'>;
  /** What else port 8443 serves. */
  foreign: string | null;
  /** Why an address cannot be opened now. */
  problem: FunnelFailureReason | null;
}

type FunnelFailure = { ok: false; reason: FunnelFailureReason; message: string; adminUrl?: string };
export type FunnelResult = { ok: true; changed: boolean; status: FunnelStatus } | FunnelFailure;

export interface FunnelDeps {
  /** Origins the server already trusts (the route passes `getTrustedOrigins()`). */
  alreadyTrusted?: readonly string[];
  readState?: () => Promise<TailscaleState>;
  run?: (cli: TailscaleCli, args: string[]) => Promise<TailscaleRunResult>;
  addTrustedOrigin?: (origin: string, alreadyTrusted: readonly string[]) => Promise<AddOriginResult>;
  savePublicMcp?: (enabled: boolean) => Promise<void>;
  isPublicMcpEnabled?: () => boolean;
  isRelayEnabled?: () => boolean;
  /** The API port of this dashboard. */
  port?: () => number;
}

const MOUNTS: Record<FunnelSurface, readonly string[]> = { bots: PUBLIC_MCP_MOUNTS, triggers: TRIGGER_MOUNTS };
const ALL_MOUNTS: readonly string[] = [...MOUNTS.bots, ...MOUNTS.triggers];

function resolveDeps(deps: FunnelDeps): Required<FunnelDeps> {
  return {
    alreadyTrusted: [],
    readState: () => {
      invalidateTailscaleStateCache();
      return readTailscaleState();
    },
    run: (cli, args) => runTailscale(cli, args, { timeoutMs: TAILSCALE_WRITE_TIMEOUT_MS }),
    addTrustedOrigin: addSavedTrustedOrigin,
    savePublicMcp: savePublicMcpEnabled,
    isPublicMcpEnabled,
    isRelayEnabled: isPublicMcpRelayEnabled,
    port: triggerDashboardPort,
    ...deps,
  };
}

// ─── What port 8443 serves ───────────────────────────────────────────────────

/** Port 8443 in `tailscale serve status --json`. */
interface PortConfig {
  /** Our mounts that are there, of both surfaces. */
  ours: ReadonlySet<string>;
  /** Port 8443 of this computer is on the public internet. */
  funnel: boolean;
  foreign: string | null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isOurs(mount: string, handler: Record<string, unknown>, port: number): boolean {
  return ALL_MOUNTS.includes(mount)
    && (handler['Proxy'] === `http://127.0.0.1:${port}${mount}` || handler['Proxy'] === `http://localhost:${port}${mount}`);
}

/**
 * `json` is a ServeConfig: `{ TCP: { "8443": { HTTPS } }, Web: { "<host>:8443": { Handlers: { "/hooks": { Proxy } } } },
 * AllowFunnel: { "<host>:8443": true }, Foreground: { "<session>": ServeConfig } }`. A command that still runs in a
 * terminal is in `Foreground`. Only that terminal can end it, so all its handlers are foreign.
 */
export function parseFunnelPort(json: unknown, host: string | null, port: number): PortConfig {
  const here = (hostPort: string) =>
    (host ? hostPort.toLowerCase() === `${host.toLowerCase()}:${TRIGGER_FUNNEL_PORT}` : hostPort.endsWith(`:${TRIGGER_FUNNEL_PORT}`));
  const ours = new Set<string>();
  const foreign: string[] = [];
  const read = (config: Record<string, unknown>, foreground: boolean) => {
    const tcp = record(record(config['TCP'])[String(TRIGGER_FUNNEL_PORT)]);
    if (tcp['TCPForward']) foreign.push(`a TCP forward to ${String(tcp['TCPForward'])}`);
    else if (tcp['HTTP']) foreign.push('a plain HTTP server');
    for (const [hostPort, web] of Object.entries(record(config['Web']))) {
      if (!here(hostPort)) continue;
      for (const [mount, value] of Object.entries(record(record(web)['Handlers']))) {
        const handler = record(value);
        if (!foreground && isOurs(mount, handler, port)) ours.add(mount);
        else foreign.push(`${String(handler['Proxy'] || handler['Path'] || 'another handler')} at ${mount}`);
      }
    }
  };
  const config = record(json);
  read(config, false);
  for (const session of Object.values(record(config['Foreground']))) read(record(session), true);
  const funnel = Object.entries(record(config['AllowFunnel'])).some(([hostPort, allowed]) => allowed === true && here(hostPort));
  return { ours, funnel, foreign: foreign.length > 0 ? foreign.join(', ') : null };
}

/** `null` when Tailscale did not answer or its answer is no JSON. */
async function readPort(cli: TailscaleCli, state: TailscaleState, deps: Required<FunnelDeps>): Promise<PortConfig | null> {
  const result = await deps.run(cli, ['serve', 'status', '--json']);
  if (!result.ok) return null;
  try {
    return parseFunnelPort(JSON.parse(result.stdout), state.magicDnsName, deps.port());
  } catch {
    return null;
  }
}

// ─── Failures ────────────────────────────────────────────────────────────────

const UNREADABLE: FunnelFailure = { ok: false, reason: 'unreadable', message: 'Overdeck could not read what Tailscale serves on port 8443.' };

/** Adds a sentence to a message that may end without a full stop. */
const withNote = (failure: FunnelFailure, note: string): FunnelFailure => ({ ...failure, message: `${failure.message.replace(/\.$/, '')}. ${note}` });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Names a cause only when Tailscale names it; everything else is its first line. */
function commandFailure(result: TailscaleRunResult): FunnelFailure {
  const output = `${result.stderr}\n${result.stdout}`;
  const firstLine = output.split('\n').map((line) => line.trim()).find(Boolean);
  if (ACCESS_DENIED_PATTERN.test(output)) return { ok: false, reason: 'access-denied', message: firstLine ?? 'Access denied.' };
  // A tailnet without Funnel prints an admin link and waits for it, so the time limit ended the call.
  const adminUrl = output.match(/https:\/\/(?:login\.tailscale\.com\/\S+|tailscale\.com\/s\/no-funnel)/)?.[0];
  if (adminUrl) return { ok: false, reason: 'funnel-disabled', message: 'Turn on Funnel for your tailnet, then try again.', adminUrl };
  const silent = result.timedOut ? 'it did not answer in time' : `it ended with code ${result.code}`;
  return { ok: false, reason: 'failed', message: `Tailscale failed: ${firstLine ?? silent}` };
}

/** Why no address can be opened now, before any command. */
function problemOf(state: TailscaleState, config: PortConfig | null): FunnelFailure | null {
  if (!state.cli || state.backendState !== 'Running') {
    return { ok: false, reason: 'not-running', message: 'Tailscale is not signed in and running on this computer.' };
  }
  if (!state.magicDnsName || !state.magicDnsEnabled || !state.httpsEnabled) {
    return {
      ok: false, reason: 'https-disabled', adminUrl: TAILSCALE_ADMIN_DNS_URL,
      message: 'Turn on MagicDNS and HTTPS certificates for your tailnet, then try again.',
    };
  }
  if (isOldServeVersion(state.version)) return { ok: false, reason: 'old-version', message: 'Update Tailscale to 1.52 or later.' };
  if (!config) return UNREADABLE;
  if (config.foreign) {
    return {
      ok: false, reason: 'foreign-handler',
      message: `Tailscale already serves something else on port 8443: ${config.foreign}. Overdeck does not change it, and opening the address would publish it too.`,
    };
  }
  return null;
}

// ─── Status ──────────────────────────────────────────────────────────────────

function statusOf(state: TailscaleState, config: PortConfig | null, deps: Required<FunnelDeps>): FunnelStatus {
  const surface = (name: FunnelSurface) => {
    const there = MOUNTS[name].filter((mount) => config?.ours.has(mount)).length;
    if (there === 0) return 'closed';
    const answers = config!.funnel && (name === 'triggers' || deps.isPublicMcpEnabled());
    return answers && there === MOUNTS[name].length ? 'open' : 'partly';
  };
  return {
    host: state.magicDnsName,
    surfaces: { bots: surface('bots'), triggers: surface('triggers') },
    foreign: config?.foreign ?? null,
    problem: problemOf(state, config)?.reason ?? null,
  };
}

export async function readFunnelStatus(overrides: FunnelDeps = {}): Promise<FunnelStatus> {
  const deps = resolveDeps({ readState: () => readTailscaleState(), ...overrides });
  const state = await deps.readState();
  return statusOf(state, state.cli ? await readPort(state.cli, state, deps) : null, deps);
}

// ─── Open and close ──────────────────────────────────────────────────────────

let queue: Promise<unknown> = Promise.resolve();

/** Runs after every earlier open and close, whatever they ended with. */
function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run);
  queue = next.catch(() => undefined);
  return next;
}

/** Ends one mount. One that is not there any more is no failure. */
async function removeMount(cli: TailscaleCli, mount: string, deps: Required<FunnelDeps>): Promise<FunnelFailure | null> {
  const result = await deps.run(cli, funnelMountOffArgs(mount));
  return result.ok || /handler does not exist/i.test(`${result.stderr}\n${result.stdout}`) ? null : commandFailure(result);
}

export function openFunnel(surface: FunnelSurface, overrides: FunnelDeps = {}): Promise<FunnelResult> {
  const deps = resolveDeps(overrides);
  return exclusive(async () => {
    const state = await deps.readState();
    const cli = state.cli;
    const before = cli ? await readPort(cli, state, deps) : null;
    const problem = problemOf(state, before);
    if (problem || !cli || !before) return problem ?? UNREADABLE;

    // Without this origin there is no public URL, and the sign-in pages answer 400.
    const origin = `https://${state.magicDnsName}`;
    try {
      const added = await deps.addTrustedOrigin(origin, deps.alreadyTrusted);
      if (!added.ok) return { ok: false, reason: 'failed', message: `Could not trust ${origin} as an address (${added.reason}).` };
    } catch (error) {
      return { ok: false, reason: 'failed', message: `Could not trust ${origin} as an address: ${errorText(error)}` };
    }

    const tried: string[] = [];
    /** Takes away what this call added. */
    const undo = async (failure: FunnelFailure): Promise<FunnelFailure> => {
      const now = await readPort(cli, state, deps);
      const left: string[] = [];
      for (const mount of tried) {
        if (before.ours.has(mount) || (now && !now.ours.has(mount))) continue;
        if (await removeMount(cli, mount, deps)) left.push(mount);
      }
      return left.length === 0 ? failure : withNote(failure, `These paths are still published: ${left.join(', ')}.`);
    };

    // A mount that is there but private runs again, because that turns on Funnel.
    for (const mount of MOUNTS[surface].filter((path) => !before.ours.has(path) || !before.funnel)) {
      tried.push(mount);
      const result = await deps.run(cli, funnelMountArgs(mount, deps.port()));
      if (!result.ok) return undo(commandFailure(result));
    }
    let after = before;
    if (tried.length > 0) {
      const read = await readPort(cli, state, deps);
      if (!read) return undo(UNREADABLE);
      if (!read.funnel || MOUNTS[surface].some((mount) => !read.ours.has(mount))) {
        return undo({ ok: false, reason: 'failed', message: 'Tailscale took the commands, but it does not publish every path.' });
      }
      after = read;
    }
    // Last, so that nothing answers before every path is there.
    const save = surface === 'bots' && !deps.isPublicMcpEnabled();
    if (save) {
      try {
        await deps.savePublicMcp(true);
      } catch (error) {
        return undo({ ok: false, reason: 'failed', message: `Could not save the setting: ${errorText(error)}` });
      }
    }
    return { ok: true, changed: save || tried.length > 0, status: statusOf(state, after, deps) };
  });
}

/** Removes the mounts of `surface` that are ours. The other surface and foreign handlers stay. */
async function unpublish(surface: FunnelSurface, deps: Required<FunnelDeps>): Promise<FunnelResult> {
  const state = await deps.readState();
  const cli = state.cli;
  // No Tailscale, nothing to remove.
  if (!cli) return { ok: true, changed: false, status: statusOf(state, null, deps) };
  const before = await readPort(cli, state, deps);
  if (!before) return state.backendState === 'Running' ? UNREADABLE : problemOf(state, null)!;
  const mounts = MOUNTS[surface].filter((mount) => before.ours.has(mount));
  if (mounts.length === 0) return { ok: true, changed: false, status: statusOf(state, before, deps) };

  let failure: FunnelFailure | null = null;
  for (const mount of mounts) {
    const failed = await removeMount(cli, mount, deps);
    failure ??= failed;
  }
  if (failure) return failure;
  const after = await readPort(cli, state, deps);
  if (!after) return UNREADABLE;
  const left = mounts.filter((mount) => after.ours.has(mount));
  if (left.length > 0) return { ok: false, reason: 'failed', message: `Tailscale still publishes ${left.join(', ')}.` };
  return { ok: true, changed: true, status: statusOf(state, after, deps) };
}

/** Only the second half of `closeFunnel`, for a caller that saved the switch itself. */
export function unpublishFunnel(surface: FunnelSurface, overrides: FunnelDeps = {}): Promise<FunnelResult> {
  const deps = resolveDeps(overrides);
  return exclusive(() => unpublish(surface, deps));
}

export function closeFunnel(surface: FunnelSurface, overrides: FunnelDeps = {}): Promise<FunnelResult> {
  const deps = resolveDeps(overrides);
  return exclusive(async () => {
    // The overdeck.ai address needs the switch too.
    const keepSwitch = surface === 'triggers' || deps.isRelayEnabled();
    const save = !keepSwitch && deps.isPublicMcpEnabled();
    if (save) {
      try {
        await deps.savePublicMcp(false);
      } catch (error) {
        return { ok: false, reason: 'failed', message: `Could not save the setting: ${errorText(error)}` };
      }
    }
    const result = await unpublish(surface, deps);
    if (result.ok) return { ...result, changed: result.changed || save };
    return keepSwitch ? result : withNote(result, 'The address answers 404 to everybody now.');
  });
}
