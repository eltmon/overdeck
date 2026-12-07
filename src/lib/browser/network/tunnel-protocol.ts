/**
 * The browser tunnel's frames (PAN-6047 §5.3, D-7). Home opens `/ws/browser-tunnel` on a linked
 * machine (the owner) over a fresh secure channel, sends one text frame naming the destination,
 * and the owner answers with exactly one text frame. After `{"ok":true}`, binary frames carry the
 * connection's bytes both ways; either end closing closes both.
 *
 * The destination is a first message rather than a query string, so home can keep warm tunnels
 * open before it knows where they go (D-6).
 */
export const BROWSER_TUNNEL_PATH = '/ws/browser-tunnel';
/** PAN-6051: a paired phone's tunnel to this machine's loopback; same frames, its own admission. */
export { BROWSER_DEVICE_TUNNEL_PATH } from '@overdeck/contracts';
/** The owner closes a tunnel that names no destination within this long. */
export const TUNNEL_DESTINATION_TIMEOUT_MS = 60_000;
export const TUNNEL_NO_DESTINATION_CLOSE_CODE = 4408;
export const TUNNEL_CONNECT_TIMEOUT_MS = 10_000;

export const TUNNEL_PRIVATE_NETWORK_SETTINGS = ['all', 'loopback', 'none'] as const;
export type TunnelPrivateNetwork = (typeof TUNNEL_PRIVATE_NETWORK_SETTINGS)[number];

export interface TunnelDestination {
  readonly v: 1;
  readonly host: string;
  readonly port: number;
  /** `all`: no private rule (default class); `loopback`/`none`: the agents class (D-5). */
  readonly privateNetwork: TunnelPrivateNetwork;
}

export const TUNNEL_FAILURE_CODES = [
  'bad_request',
  'destination_blocked',
  'dns_failed',
  'connect_refused',
  'connect_failed',
  'proxy_failed',
  'proxy_unsupported',
] as const;
export type TunnelFailureCode = (typeof TUNNEL_FAILURE_CODES)[number];

export type TunnelAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: TunnelFailureCode; readonly message: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The destination frame, or null when it is not one (the owner answers `bad_request`). */
export function parseTunnelDestination(text: string): TunnelDestination | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== 1) return null;
  const { host, port, privateNetwork } = value;
  if (typeof host !== 'string' || host.length < 1 || host.length > 253) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!(TUNNEL_PRIVATE_NETWORK_SETTINGS as readonly unknown[]).includes(privateNetwork)) return null;
  return { v: 1, host, port, privateNetwork: privateNetwork as TunnelPrivateNetwork };
}

/** The owner's answer frame, or null when it is not one. */
export function parseTunnelAnswer(text: string): TunnelAnswer | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  if (value.ok === true) return { ok: true };
  if (value.ok !== false || typeof value.message !== 'string') return null;
  if (!(TUNNEL_FAILURE_CODES as readonly unknown[]).includes(value.code)) return null;
  return { ok: false, code: value.code as TunnelFailureCode, message: value.message };
}
