/**
 * PAN-7396: whether this machine should spare its network link.
 *
 * `network.data_mode` is `normal` (default), `auto` or `low` (global config only). It is
 * read again at every check, so a change applies without a restart. `auto`
 * asks two sources that cost no traffic: the default gateway, and
 * NetworkManager's metered flag. Both are needed: NetworkManager reports an
 * iPhone hotspot as "not metered (guessed)", but every iOS hotspot is
 * 172.20.10.0/28 with the phone at 172.20.10.1.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

// Made at the call: every GitHub door loads this module, also in tests whose child_process is a partial mock.
const execFileAsync = (file: string, args: string[], options: { encoding: 'utf-8'; timeout: number }) => promisify(execFile)(file, args, options);

export type DataModeSetting = 'auto' | 'normal' | 'low';
export const DATA_MODE_CHECK_MS = 30_000;
const IOS_HOTSPOT_GATEWAY = '172.20.10.1';

export interface DataModeState {
  setting: DataModeSetting;
  low: boolean;
  /** Why, for the operator: `set in the config`, `iPhone hotspot`, `metered connection`. Null while not low. */
  reason: string | null;
}

let state: DataModeState = { setting: 'normal', low: false, reason: null };
const listeners = new Set<(state: DataModeState) => void>();

/** The last known answer. Cheap: every background call reads it. */
export function isLowData(): boolean {
  return state.low;
}

export function dataModeState(): DataModeState {
  return { ...state };
}

/** Set while the first check of `startDataModeWatch` runs. */
let firstCheck: Promise<unknown> | null = null;

/** Null once the mode is known. Until then background requests wait: a page can connect before the check is over. */
export function pendingDataMode(): Promise<unknown> | null {
  return firstCheck;
}

/** Called when `low` or its reason changes. Returns the unsubscribe function. */
export function onDataModeChange(listener: (state: DataModeState) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setDataModeState(next: DataModeState): void {
  const changed = next.low !== state.low || next.reason !== state.reason || next.setting !== state.setting;
  state = next;
  if (changed) for (const listener of listeners) listener({ ...next });
}

/** `/proc/net/route` spells an address as little-endian hex. */
export function defaultGatewaysFromProcRoute(text: string): string[] {
  return text.split('\n').slice(1).flatMap((line) => {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== '00000000' || !gateway || !/^[0-9A-F]{8}$/i.test(gateway) || gateway === '00000000') return [];
    return [gateway.match(/../g)!.reverse().map((byte) => Number.parseInt(byte, 16)).join('.')];
  });
}

async function defaultGateways(): Promise<string[]> {
  if (process.platform === 'linux') return defaultGatewaysFromProcRoute(await readFile('/proc/net/route', 'utf-8'));
  if (process.platform === 'darwin') {
    const { stdout } = await execFileAsync('route', ['-n', 'get', 'default'], { encoding: 'utf-8', timeout: 5_000 });
    return [/gateway:\s*(\S+)/.exec(stdout)?.[1]].filter((gateway): gateway is string => gateway !== undefined);
  }
  return [];
}

/** `/proc/net/ipv6_route`: a default route is ::/0 with a next hop, not the kernel's unreachable entry on `lo`. */
export function hasIpv6DefaultRoute(text: string): boolean {
  return text.split('\n').some((line) => {
    const fields = line.trim().split(/\s+/);
    return /^0{32}$/.test(fields[0] ?? '') && fields[1] === '00' && fields.length === 10 && fields[9] !== 'lo';
  });
}

/** Whether this machine has any way out. False only when it is known to have none. */
export async function hasDefaultRoute(): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  try {
    if (defaultGatewaysFromProcRoute(await readFile('/proc/net/route', 'utf-8')).length > 0) return true;
    // A point-to-point link (a VPN, a modem) has a default route without a gateway address.
    if (/^\S+\s+00000000\s+00000000\s+\S+(?:\s+\S+){3}\s+00000000\s/m.test(await readFile('/proc/net/route', 'utf-8'))) return true;
    return hasIpv6DefaultRoute(await readFile('/proc/net/ipv6_route', 'utf-8').catch(() => ''));
  } catch {
    return true;
  }
}

/** NetworkManager's NMMetered: 1 = yes, 3 = guessed yes. */
async function networkManagerSaysMetered(): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const name = 'org.freedesktop.NetworkManager';
  const { stdout } = await execFileAsync('busctl', ['get-property', name, '/org/freedesktop/NetworkManager', name, 'Metered'], { encoding: 'utf-8', timeout: 5_000 });
  return /^u [13]\s*$/.test(stdout);
}

export interface DetectDeps {
  gateways?: () => Promise<string[]>;
  metered?: () => Promise<boolean>;
}

/** Why the link is a metered one, or null. A source that cannot answer says nothing. */
export async function detectLowDataLink(deps: DetectDeps = {}): Promise<string | null> {
  const [gateways, metered] = await Promise.all([
    (deps.gateways ?? defaultGateways)().catch((): string[] => []),
    (deps.metered ?? networkManagerSaysMetered)().catch(() => false),
  ]);
  // The first default route is the one traffic takes only when metrics agree; any hotspot route is reason enough.
  if (gateways.includes(IOS_HOTSPOT_GATEWAY)) return 'iPhone hotspot';
  return metered ? 'metered connection' : null;
}

export async function refreshDataMode(readSetting: () => Promise<DataModeSetting>, deps: DetectDeps = {}): Promise<DataModeState> {
  const setting = await readSetting().catch(() => state.setting);
  const reason = setting === 'low' ? 'set in the config' : setting === 'auto' ? await detectLowDataLink(deps) : null;
  setDataModeState({ setting, low: reason !== null, reason });
  return dataModeState();
}

/** Keep the answer current. Await `ready` before starting anything that polls. */
export function startDataModeWatch(readSetting: () => Promise<DataModeSetting>, deps: DetectDeps = {}): { ready: Promise<DataModeState>; stop: () => void } {
  const ready = refreshDataMode(readSetting, deps);
  const settled = ready.catch(() => undefined).then(() => { if (firstCheck === settled) firstCheck = null; });
  firstCheck = settled;
  const timer = setInterval(() => void refreshDataMode(readSetting, deps), DATA_MODE_CHECK_MS);
  timer.unref?.();
  return { ready, stop: () => clearInterval(timer) };
}

export function resetDataModeForTests(): void {
  state = { setting: 'normal', low: false, reason: null };
  firstCheck = null;
  listeners.clear();
}
