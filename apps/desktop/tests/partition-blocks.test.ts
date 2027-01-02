/**
 * PAN-8474 WI-6: the address blocks on a native tab's Electron session.
 */
import { describe, expect, it, vi } from "vitest";

import { installPartitionBlocks, type BlockableSession, type PartitionBlockRules } from "../src/browser/partition-blocks.js";

type Listener = (details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void;

/** Patterns as the server sends them (navigation-policy.ts). */
const PATTERNS = ["*://*:3011/*", "*://*:80/*", "*://overdeck.localhost/*", "*://overdeck.localhost:*", "*://10.*", "*://169.254.*", "*://[fd*", "*://*.internal/*", "*://*.internal:*"];

function setup(rules: Partial<PartitionBlockRules> = {}, names: Record<string, readonly string[]> = {}) {
  const resolveHost = vi.fn(async (host: string) => {
    const addresses = names[host];
    if (!addresses) throw new Error("net::ERR_NAME_NOT_RESOLVED");
    return { endpoints: addresses.map((address) => ({ address })) };
  });
  const onBeforeRequest = vi.fn();
  const onHeadersReceived = vi.fn();
  const session = { resolveHost, webRequest: { onBeforeRequest, onHeadersReceived } } as unknown as BlockableSession;
  const replace = installPartitionBlocks(session, { patterns: PATTERNS, proxied: false, ...rules });
  const listener = onBeforeRequest.mock.calls[0]![0] as Listener;
  const cancelled = (url: string) => new Promise<boolean>((resolve) => listener({ url }, ({ cancel }) => resolve(cancel === true)));
  const answered = onHeadersReceived.mock.calls[0]![0] as (details: object, callback: (response: { cancel?: boolean }) => void) => void;
  /** Whether an answer of `https://site.test/a/b` with this status and header is refused. */
  const redirectCancelled = (statusCode: number, responseHeaders?: Record<string, string[]>) =>
    new Promise<boolean>((resolve) => answered({ url: "https://site.test/a/b", statusCode, responseHeaders }, ({ cancel }) => resolve(cancel === true)));
  return { cancelled, redirectCancelled, replace, resolveHost, onBeforeRequest, onHeadersReceived };
}

describe("installPartitionBlocks", () => {
  it("cancels http and WebSocket requests to a blocked port, name or address", async () => {
    const { cancelled } = setup();
    for (const url of ["http://127.0.0.1:3011/api", "ws://localhost:3011/ws/rpc", "https://overdeck.localhost/", "https://overdeck.localhost./", "http://10.0.0.1:8080/", "http://[fd00::1]/", "http://db.internal:5432/"]) {
      expect(await cancelled(url), url).toBe(true);
    }
  });

  it("never compares the path, the query or the credentials", async () => {
    const { cancelled } = setup({}, { "a.test": ["93.184.215.14"] });
    for (const url of ["https://a.test/?to=http://10.0.0.1/", "https://a.test/http://10.1/", "https://10.1:x@a.test/", "https://a.test/#http://x:3011/"]) {
      expect(await cancelled(url), url).toBe(false);
    }
  });

  it("compares the default port written out as well", async () => {
    const { cancelled } = setup({}, { "a.test": ["93.184.215.14"] });
    expect(await cancelled("http://a.test/")).toBe(true);
    expect(await cancelled("ws://a.test/")).toBe(true);
    expect(await cancelled("https://a.test/")).toBe(false);
  });

  it("cancels a name that resolves to a blocked address, IPv6 included", async () => {
    const { cancelled } = setup({}, { "v4.test": ["93.184.215.14", "10.0.0.9"], "v6.test": ["fd00::9"], "mapped.test": ["::ffff:10.0.0.9"], "open.test": ["93.184.215.14", "2606:2800::1"] });
    expect(await cancelled("https://v4.test/")).toBe(true);
    expect(await cancelled("https://v6.test/")).toBe(true);
    expect(await cancelled("https://mapped.test/")).toBe(true);
    expect(await cancelled("https://open.test/")).toBe(false);
  });

  it("sees the IPv4 address inside an IPv4-mapped IPv6 address", async () => {
    const { cancelled } = setup();
    expect(await cancelled("https://[::ffff:10.0.0.1]/")).toBe(true);
    expect(await cancelled("https://[::ffff:93.184.215.14]/")).toBe(false);
  });

  it("lets a name that does not resolve go on, unless its text is blocked", async () => {
    const { cancelled } = setup();
    expect(await cancelled("https://only-the-proxy-knows.test/")).toBe(false);
    expect(await cancelled("https://unknown.internal/")).toBe(true);
  });

  it("leaves names to the other machine behind a SOCKS proxy, and still compares their text", async () => {
    const { cancelled, resolveHost } = setup({ proxied: true }, { "a.test": ["10.0.0.9"] });
    expect(await cancelled("https://a.test/")).toBe(false);
    expect(await cancelled("https://db.internal/")).toBe(true);
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("takes new patterns without a second listener", async () => {
    const { cancelled, replace, onBeforeRequest, onHeadersReceived } = setup({ patterns: [] }, { "a.test": ["10.0.0.9"] });
    expect(await cancelled("https://a.test/")).toBe(false);
    replace({ patterns: PATTERNS, proxied: false });
    expect(await cancelled("https://a.test/")).toBe(true);
    replace({ patterns: [], proxied: false });
    expect(await cancelled("http://10.0.0.1/")).toBe(false);
    expect(onBeforeRequest).toHaveBeenCalledTimes(1);
    expect(onHeadersReceived).toHaveBeenCalledTimes(1);
  });

  it("looks up no address literal and no scheme without a host", async () => {
    const { cancelled, resolveHost } = setup();
    for (const url of ["https://93.184.215.14/", "https://[2606:2800::1]/", "data:text/html,http://10.0.0.1/", "blob:https://a.test/10.1"]) {
      expect(await cancelled(url), url).toBe(false);
    }
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("refuses a redirect to a blocked address at the answer that asks for it", async () => {
    const { redirectCancelled } = setup({}, { "v4.test": ["10.0.0.9"], "site.test": ["93.184.215.14"] });
    for (const status of [301, 302, 303, 307, 308]) expect(await redirectCancelled(status, { Location: ["http://10.0.0.1:8080/"] }), String(status)).toBe(true);
    expect(await redirectCancelled(302, { location: ["//v4.test/x"] })).toBe(true);
    expect(await redirectCancelled(302, { location: ["https://site.test/", "http://10.0.0.1/"] })).toBe(true);
    expect(await redirectCancelled(302, { location: ["http://["] })).toBe(true);
    expect(await redirectCancelled(302, { location: ["/c?to=http://10.0.0.1/"] })).toBe(false);
  });

  it("leaves every answer alone that is no redirect", async () => {
    const { redirectCancelled } = setup();
    expect(await redirectCancelled(201, { Location: ["http://10.0.0.1/"] })).toBe(false);
    expect(await redirectCancelled(302, { "content-type": ["text/html"] })).toBe(false);
    expect(await redirectCancelled(200)).toBe(false);
  });

  it("cancels the request when its own code fails", async () => {
    const { cancelled, resolveHost } = setup();
    resolveHost.mockResolvedValueOnce({} as never);
    expect(await cancelled("https://a.test/")).toBe(true);
    expect(await cancelled("not a url")).toBe(true);
  });
});
