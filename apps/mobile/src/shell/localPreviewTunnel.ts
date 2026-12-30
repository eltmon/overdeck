/**
 * The byte pump of "Open on this device" (PAN-6051 D-12, FR-10).
 *
 * Overdeck's secure channel (Noise over WebRTC) lives only in this WebView's JavaScript, so the
 * native SOCKS listener cannot open its own tunnel the way t3code's does. Instead each SOCKS
 * `CONNECT` reaches here as a plugin `connect` event, and this pump:
 *
 * 1. refuses any host but the stand-in `ovdk.test` before dialing (`destination_blocked`);
 * 2. opens `/ws/browser-device-tunnel` (the channel shim routes it to the machine) and sends the
 *    browser tunnel's destination frame `{"v":1,"host":"localhost","port":<p>,"privateNetwork":"loopback"}`;
 * 3. maps the machine's first text frame to `connectResult` (`{"ok":true}`, or its code and message);
 * 4. relays bytes: binary frames from the machine become `write` calls (base64, at most 64 KiB per
 *    slice, one outstanding call per connection, in order); `data` events from the page become
 *    binary sends;
 * 5. closes both sides together: the socket closing ends the native connection (after its queued
 *    writes), and a native `end` or the screen closing closes the socket.
 *
 * The machine checks the destination again (loopback only, `ws-browser-device-tunnel.ts`).
 */
import { BROWSER_DEVICE_TUNNEL_PATH } from '@overdeck/contracts';

import type { LocalPreviewConnect, OverdeckLocalPreviewPlugin } from '../native/localPreview';
import { LOCAL_PREVIEW_HOST } from '../native/localPreview';

/** The most bytes one `write` call carries. */
export const LOCAL_PREVIEW_CHUNK_BYTES = 64 * 1024;

export type LocalPreviewPumpPlugin = Pick<OverdeckLocalPreviewPlugin, 'connectResult' | 'write' | 'end' | 'addListener'>;

export interface LocalPreviewPumpDeps {
  readonly plugin: LocalPreviewPumpPlugin;
  /** Opens the tunnel socket; the default is `new WebSocket(url)`, which the channel shim routes. */
  readonly openSocket?: (url: string) => WebSocket;
  /** The page location the shim routes `/ws/` on; the default is `window.location`. */
  readonly location?: Pick<Location, 'protocol' | 'host'>;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The machine's one text answer: `{"ok":true}` or `{"ok":false,"code","message"}`. */
type TunnelAnswerFrame = { readonly ok?: unknown; readonly code?: unknown; readonly message?: unknown };

interface Connection {
  readonly socket: WebSocket;
  answered: boolean;
  closed: boolean;
  /** Writes to the page, chained so one is outstanding at a time. */
  writes: Promise<void>;
  /** Page bytes that arrived before the machine answered. */
  readonly early: Uint8Array<ArrayBuffer>[];
}

/** Starts the pump; the returned function stops it and closes every connection. */
export async function startLocalPreviewPump(deps: LocalPreviewPumpDeps): Promise<() => Promise<void>> {
  const { plugin } = deps;
  const location = deps.location ?? window.location;
  const url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BROWSER_DEVICE_TUNNEL_PATH}`;
  const openSocket = deps.openSocket ?? ((target: string) => new WebSocket(target));
  const connections = new Map<string, Connection>();

  const finish = (connectionId: string, connection: Connection) => {
    if (connection.closed) return;
    connection.closed = true;
    connections.delete(connectionId);
    if (connection.socket.readyState === WebSocket.CONNECTING || connection.socket.readyState === WebSocket.OPEN) connection.socket.close();
    // The page side ends after the bytes already queued for it.
    connection.writes = connection.writes.then(() => plugin.end({ connectionId })).catch(() => undefined);
  };

  const onConnect = ({ connectionId, host, port }: LocalPreviewConnect) => {
    if (host.toLowerCase() !== LOCAL_PREVIEW_HOST) {
      void plugin.connectResult({
        connectionId,
        ok: false,
        code: 'destination_blocked',
        message: "Open on this device reaches only programs on the machine's own loopback (localhost).",
      });
      return;
    }
    const socket = openSocket(url);
    socket.binaryType = 'arraybuffer';
    const connection: Connection = { socket, answered: false, closed: false, writes: Promise.resolve(), early: [] };
    connections.set(connectionId, connection);
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ v: 1, host: 'localhost', port, privateNetwork: 'loopback' }));
    });
    socket.addEventListener('message', (event: MessageEvent) => {
      if (connection.closed) return;
      if (!connection.answered) {
        if (typeof event.data !== 'string') return;
        let answer: TunnelAnswerFrame | null = null;
        try {
          answer = JSON.parse(event.data) as TunnelAnswerFrame | null;
        } catch {
          answer = null;
        }
        connection.answered = true;
        if (answer?.ok === true) {
          void plugin.connectResult({ connectionId, ok: true });
          for (const bytes of connection.early.splice(0)) socket.send(bytes);
          return;
        }
        void plugin.connectResult({
          connectionId,
          ok: false,
          code: typeof answer?.code === 'string' ? answer.code : 'connect_failed',
          message: typeof answer?.message === 'string' ? answer.message : 'The machine did not open the connection.',
        });
        finish(connectionId, connection);
        return;
      }
      if (!(event.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(event.data);
      for (let offset = 0; offset < bytes.length; offset += LOCAL_PREVIEW_CHUNK_BYTES) {
        const slice = encodeBase64(bytes.subarray(offset, offset + LOCAL_PREVIEW_CHUNK_BYTES));
        connection.writes = connection.writes.then(() => plugin.write({ connectionId, base64: slice }));
      }
      connection.writes = connection.writes.catch(() => finish(connectionId, connection));
    });
    socket.addEventListener('close', () => {
      if (!connection.answered && !connection.closed) {
        connection.answered = true;
        void plugin.connectResult({ connectionId, ok: false, code: 'connect_failed', message: 'The machine could not be reached.' });
      }
      finish(connectionId, connection);
    });
  };

  const handles = await Promise.all([
    plugin.addListener('connect', onConnect),
    plugin.addListener('data', ({ connectionId, base64 }) => {
      const connection = connections.get(connectionId);
      if (!connection || connection.closed) return;
      const bytes = decodeBase64(base64);
      if (connection.answered && connection.socket.readyState === WebSocket.OPEN) connection.socket.send(bytes);
      else connection.early.push(bytes);
    }),
    plugin.addListener('end', ({ connectionId }) => {
      const connection = connections.get(connectionId);
      if (connection) finish(connectionId, connection);
    }),
    plugin.addListener('closed', () => {
      for (const [connectionId, connection] of [...connections]) finish(connectionId, connection);
    }),
  ]);

  return async () => {
    for (const [connectionId, connection] of [...connections]) finish(connectionId, connection);
    await Promise.all(handles.map((handle) => handle.remove()));
  };
}
