import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeBase64, encodeBase64, LOCAL_PREVIEW_CHUNK_BYTES, startLocalPreviewPump, type LocalPreviewPumpPlugin } from '../localPreviewTunnel';

// PAN-6051 WI-18 (D-12): the byte pump between the native SOCKS listener and the device tunnel.

type Listener = (event: never) => void;

class FakePlugin {
  readonly listeners = new Map<string, Listener[]>();
  readonly calls: Array<{ method: string; options: Record<string, unknown> }> = [];
  /** A write that resolves only when the test releases it. */
  holdWrites = false;
  readonly heldWrites: Array<() => void> = [];
  addListener = vi.fn(async (event: string, listener: Listener) => {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return { remove: async () => this.listeners.set(event, (this.listeners.get(event) ?? []).filter((entry) => entry !== listener)) };
  });
  connectResult = vi.fn(async (options: Record<string, unknown>) => void this.calls.push({ method: 'connectResult', options }));
  write = vi.fn(async (options: Record<string, unknown>) => {
    this.calls.push({ method: 'write', options });
    if (this.holdWrites) await new Promise<void>((resolve) => this.heldWrites.push(resolve));
  });
  end = vi.fn(async (options: Record<string, unknown>) => void this.calls.push({ method: 'end', options }));
  emit(event: string, payload: unknown) {
    for (const listener of this.listeners.get(event) ?? []) (listener as (value: unknown) => void)(payload);
  }
}

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  readonly sent: Array<string | Uint8Array> = [];
  private readonly handlers = new Map<string, Array<(event: unknown) => void>>();
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  addEventListener(type: string, handler: (event: unknown) => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', {});
  }
  emit(type: string, event: unknown) {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
  open() {
    this.readyState = 1;
    this.emit('open', {});
  }
  receive(data: string | ArrayBuffer) {
    this.emit('message', { data });
  }
}

const LOCATION = { protocol: 'https:', host: 'localhost' };
let plugin: FakePlugin;
let stop: () => Promise<void>;

async function start() {
  stop = await startLocalPreviewPump({
    plugin: plugin as unknown as LocalPreviewPumpPlugin,
    openSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
    location: LOCATION,
  });
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const text = (bytes: string | Uint8Array) => (typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  plugin = new FakePlugin();
});

afterEach(async () => {
  await stop?.();
  vi.useRealTimers();
});

describe('startLocalPreviewPump', () => {
  it('opens the device tunnel for a stand-in connect and asks for localhost on that port', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'ovdk.test', port: 5173 });
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toBe('wss://localhost/ws/browser-device-tunnel');
    socket.open();
    expect(socket.sent).toEqual([JSON.stringify({ v: 1, host: 'localhost', port: 5173, privateNetwork: 'loopback' })]);
  });

  it('answers ok and relays bytes both ways in order', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'OVDK.test', port: 5173 });
    const socket = FakeSocket.instances[0]!;
    socket.open();
    // The page sends its request before the machine answers; it waits for ok.
    plugin.emit('data', { connectionId: 'c1', base64: encodeBase64(new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n')) });
    socket.receive('{"ok":true}');
    await flush();
    expect(plugin.connectResult).toHaveBeenCalledWith({ connectionId: 'c1', ok: true });
    expect(text(socket.sent[1]!)).toBe('GET / HTTP/1.1\r\n\r\n');
    socket.receive(new TextEncoder().encode('HTTP/1.1 200 OK\r\n').buffer);
    socket.receive(new TextEncoder().encode('\r\nhello').buffer);
    await flush();
    const writes = plugin.calls.filter((call) => call.method === 'write').map((call) => text(decodeBase64(call.options.base64 as string)));
    expect(writes).toEqual(['HTTP/1.1 200 OK\r\n', '\r\nhello']);
    plugin.emit('data', { connectionId: 'c1', base64: encodeBase64(new TextEncoder().encode('more')) });
    expect(text(socket.sent[2]!)).toBe('more');
  });

  it('slices large frames into 64 KiB writes with one outstanding at a time', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'ovdk.test', port: 3000 });
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive('{"ok":true}');
    plugin.holdWrites = true;
    socket.receive(new Uint8Array(LOCAL_PREVIEW_CHUNK_BYTES * 2 + 10).buffer);
    await flush();
    expect(plugin.write).toHaveBeenCalledTimes(1);
    plugin.heldWrites.shift()!();
    await flush();
    expect(plugin.write).toHaveBeenCalledTimes(2);
    plugin.heldWrites.shift()!();
    await flush();
    plugin.heldWrites.shift()!();
    await flush();
    const sizes = plugin.calls.filter((call) => call.method === 'write').map((call) => decodeBase64(call.options.base64 as string).length);
    expect(sizes).toEqual([LOCAL_PREVIEW_CHUNK_BYTES, LOCAL_PREVIEW_CHUNK_BYTES, 10]);
  });

  it("passes on the machine's refusal and closes the socket", async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'ovdk.test', port: 9 });
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(JSON.stringify({ ok: false, code: 'connect_refused', message: 'Nothing is listening on localhost:9.' }));
    await flush();
    expect(plugin.connectResult).toHaveBeenCalledWith({ connectionId: 'c1', ok: false, code: 'connect_refused', message: 'Nothing is listening on localhost:9.' });
    expect(socket.readyState).toBe(3);
    expect(plugin.end).toHaveBeenCalledWith({ connectionId: 'c1' });
  });

  it('refuses any other host without opening a socket', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'example.com', port: 443 });
    await flush();
    expect(FakeSocket.instances).toEqual([]);
    expect(plugin.connectResult).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c1', ok: false, code: 'destination_blocked' }));
  });

  it('ends the page side when the machine closes, and closes the socket when the page ends', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'ovdk.test', port: 5173 });
    plugin.emit('connect', { connectionId: 'c2', host: 'ovdk.test', port: 5173 });
    const [first, second] = FakeSocket.instances as [FakeSocket, FakeSocket];
    for (const socket of [first, second]) {
      socket.open();
      socket.receive('{"ok":true}');
    }
    first.close();
    await flush();
    expect(plugin.end).toHaveBeenCalledWith({ connectionId: 'c1' });
    plugin.emit('end', { connectionId: 'c2' });
    expect(second.readyState).toBe(3);
  });

  it('closes every connection when the native screen closes', async () => {
    await start();
    plugin.emit('connect', { connectionId: 'c1', host: 'ovdk.test', port: 5173 });
    FakeSocket.instances[0]!.open();
    plugin.emit('closed', {});
    expect(FakeSocket.instances[0]!.readyState).toBe(3);
  });
});
