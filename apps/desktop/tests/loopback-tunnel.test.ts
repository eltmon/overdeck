import { connect, type Socket } from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { doorHost, doorUrl, isLoopbackName, isLoopbackPageUrl, listenSocks, parseConnect, routeSession, UNSPECIFIED_ADDRESS_URLS } from "../src/browser/loopback-tunnel";

// PAN-6050 WI-18 (D-13): the SOCKS listener of the preview tunnel.

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const domainConnect = (host: string, port: number) =>
  Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host, "latin1"), Buffer.from([port >> 8, port & 0xff])]);

/** Sends the greeting and the request, and collects every byte the listener answers. */
async function socksExchange(port: number, request: Buffer): Promise<Buffer> {
  const socket: Socket = connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(Buffer.from([5, 1, 0]));
  socket.write(request);
  await new Promise<void>((resolve) => {
    socket.once("close", () => resolve());
    setTimeout(() => {
      socket.destroy();
      resolve();
    }, 2_000);
  });
  return Buffer.concat(chunks);
}

describe("SOCKS listener (ac1)", () => {
  it("replies 0x02 to a CONNECT to example.com and opens no tunnel", async () => {
    const dial = vi.fn();
    const { port, server } = await listenSocks({ remote: () => ({ baseUrl: "https://desk.example", token: "t" }), isOwnConnection: async () => true, dial });
    servers.push(server);
    const answer = await socksExchange(port, domainConnect("example.com", 443));
    expect([...answer.subarray(0, 2)]).toEqual([5, 0]);
    expect([...answer.subarray(2, 4)]).toEqual([5, 2]);
    expect(dial).not.toHaveBeenCalled();
  });

  it("tunnels a CONNECT to localhost through the door and pipes bytes", async () => {
    const remoteEnd = new PassThrough();
    const dial = vi.fn(async () => remoteEnd);
    const { port, server } = await listenSocks({ remote: () => ({ baseUrl: "https://desk.example", token: "t" }), isOwnConnection: async () => true, dial });
    servers.push(server);
    const socket = connect(port, "127.0.0.1");
    const received: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(Buffer.from([5, 1, 0]));
    socket.write(domainConnect("app.localhost", 5173));
    await vi.waitFor(() => expect(Buffer.concat(received).length).toBeGreaterThanOrEqual(12));
    expect(dial).toHaveBeenCalledWith({ baseUrl: "https://desk.example", token: "t" }, "app.localhost", 5173);
    expect([...Buffer.concat(received).subarray(2, 4)]).toEqual([5, 0]);
    socket.destroy();
  });

  it("refuses another user's client before its request", async () => {
    const dial = vi.fn();
    const { port, server } = await listenSocks({ remote: () => null, isOwnConnection: async () => false, dial });
    servers.push(server);
    const answer = await socksExchange(port, domainConnect("localhost", 80));
    expect([...answer]).toEqual([5, 0xff]);
    expect(dial).not.toHaveBeenCalled();
  });
});

describe("addresses", () => {
  it("parses IPv4, IPv6 and domain CONNECTs and allows loopback only", () => {
    expect(parseConnect(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 80]))).toEqual({ host: "127.0.0.1", port: 80 });
    expect(parseConnect(Buffer.from([5, 1, 0, 1, 10, 0, 0, 5, 0, 80]))).toEqual({ refusal: 2 });
    expect(parseConnect(Buffer.concat([Buffer.from([5, 1, 0, 4]), Buffer.from("00000000000000000000000000000001", "hex"), Buffer.from([0, 80])]))).toEqual({ host: "::1", port: 80 });
    expect(parseConnect(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 80]))).toEqual({ refusal: 7 });
    expect(parseConnect(Buffer.from([5, 1, 0, 1, 127]))).toBeUndefined();
    expect(isLoopbackName("localhost.")).toBe(true);
    expect(isLoopbackName("api.localhost")).toBe(true);
    expect(isLoopbackName("example.com")).toBe(false);
    expect(doorHost("app.localhost")).toBe("localhost");
    expect(doorHost("127.0.0.2")).toBe("127.0.0.1");
    expect(doorHost("[::1]")).toBe("::1");
    expect(doorUrl("https://desk.example:3011/")).toBe("wss://desk.example:3011/ws/browser-desktop-tunnel");
    expect(doorUrl("http://100.64.0.1:3011")).toBe("ws://100.64.0.1:3011/ws/browser-desktop-tunnel");
  });

  it("knows which pages Open on this computer applies to", () => {
    expect(isLoopbackPageUrl("http://localhost:5173/")).toBe(true);
    expect(isLoopbackPageUrl("http://127.0.0.1:3000/x")).toBe(true);
    expect(isLoopbackPageUrl("http://0.0.0.0:8080/")).toBe(true);
    expect(isLoopbackPageUrl("https://example.com/")).toBe(false);
    expect(isLoopbackPageUrl("file:///tmp/x.html")).toBe(false);
  });

  it("routes a session's loopback traffic through the listener and the unspecified address to localhost", async () => {
    let redirect: ((details: { url: string }, callback: (response: object) => void) => void) | undefined;
    const session = {
      setProxy: vi.fn(async () => undefined),
      webRequest: { onBeforeRequest: vi.fn((_filter: object, listener: typeof redirect) => void (redirect = listener)) },
      closeAllConnections: vi.fn(async () => undefined),
    };
    await routeSession(session as never, 41234);
    expect(session.setProxy).toHaveBeenCalledWith({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:41234", proxyBypassRules: "*,<-loopback>,169.254.0.0/16,fe80::/10" });
    expect(session.webRequest.onBeforeRequest).toHaveBeenCalledWith({ urls: UNSPECIFIED_ADDRESS_URLS }, expect.any(Function));
    const callback = vi.fn();
    redirect!({ url: "http://0.0.0.0:5173/a" }, callback);
    expect(callback).toHaveBeenCalledWith({ redirectURL: "http://localhost:5173/a" });
    redirect!({ url: "ws://0.0.0.0:5173/hmr" }, callback);
    expect(callback).toHaveBeenLastCalledWith({ cancel: true });
    expect(session.closeAllConnections).toHaveBeenCalled();
  });
});
