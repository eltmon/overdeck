import { connect, createServer, type Server, type Socket } from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TunnelRefusedError } from "../src/browser/loopback-tunnel";
import { createPortForwards, MAX_FORWARD_CONNECTIONS, PortForwardError, probeSharesLoopback, SAME_MACHINE_MESSAGE } from "../src/browser/port-forwards";

// PAN-6050 WI-19 (D-13, T3-39): forwarded ports.

const REMOTE = { baseUrl: "https://desk.example", token: "t", environmentId: "env-desk" };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const occupy = () =>
  new Promise<Server>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const forwards = (overrides: Partial<Parameters<typeof createPortForwards>[0]> = {}) => {
  const created = createPortForwards({
    remote: () => REMOTE,
    isOwnConnection: async () => true,
    dial: async () => new PassThrough(),
    sharesLoopback: async () => false,
    servedOverIpv6: async () => false,
    ...overrides,
  });
  cleanup.push(() => {
    for (const forward of created.list()) created.stop(forward.id);
  });
  return created;
};

describe("port forwards", () => {
  it("binds an ephemeral port when local port P is taken and reports it (ac1)", async () => {
    const taken = await occupy();
    cleanup.push(() => taken.close());
    const port = (taken.address() as { port: number }).port;
    const forward = await forwards().forward(port);
    expect(forward).toMatchObject({ id: `env-desk:${port}`, environmentId: "env-desk", remotePort: port });
    expect(forward.localPort).not.toBe(port);
    expect(forward.localPort).toBeGreaterThan(0);
  });

  it("uses the same local port when it is free", async () => {
    const free = await occupy();
    const port = (free.address() as { port: number }).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    expect((await forwards().forward(port)).localPort).toBe(port);
  });

  it(`closes the ${MAX_FORWARD_CONNECTIONS + 1}th connection while ${MAX_FORWARD_CONNECTIONS} are open (ac2)`, async () => {
    const created = forwards();
    const forward = await created.forward(0);
    const sockets: Socket[] = [];
    cleanup.push(() => sockets.forEach((socket) => socket.destroy()));
    for (let index = 0; index < MAX_FORWARD_CONNECTIONS; index++) {
      const socket = connect(forward.localPort, "127.0.0.1");
      socket.on("error", () => undefined);
      sockets.push(socket);
    }
    await vi.waitFor(() => expect(created.connections(forward.id)).toBe(MAX_FORWARD_CONNECTIONS));
    const extra = connect(forward.localPort, "127.0.0.1");
    extra.on("error", () => undefined);
    await new Promise<void>((resolve) => extra.once("close", () => resolve()));
    expect(created.connections(forward.id)).toBe(MAX_FORWARD_CONNECTIONS);
  });

  it("refuses a machine that shares this computer's localhost (ac3)", async () => {
    const failure = await forwards({ sharesLoopback: async () => true }).forward(5173).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PortForwardError);
    expect(failure).toMatchObject({ code: "same_machine", message: SAME_MACHINE_MESSAGE });
    expect(SAME_MACHINE_MESSAGE).toBe("This machine shares your computer's localhost; open the page directly.");
  });

  it("lists, announces and stops forwards", async () => {
    const created = forwards();
    const seen: number[] = [];
    created.subscribe((list) => seen.push(list.length));
    const a = await created.forward(0);
    expect(await created.forward(0)).toBe(a);
    created.stop(a.id);
    expect(created.list()).toEqual([]);
    expect(seen).toEqual([1, 0]);
  });
});

describe("forwards and machine switches (review)", () => {
  it("carries nothing to another machine and is dropped once the desktop shows another one", async () => {
    let remote: typeof REMOTE | null = REMOTE;
    const dial = vi.fn(async () => new PassThrough());
    const created = forwards({ remote: () => remote, dial });
    const forward = await created.forward(0);
    remote = { ...REMOTE, environmentId: "env-other" };
    const socket = connect(forward.localPort, "127.0.0.1");
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    expect(dial).not.toHaveBeenCalled();
    expect(created.list()).toEqual([]);
  });
});

describe("sharesLoopback probe", () => {
  it("is true when the nonce comes back to this computer's probe", async () => {
    // The tunnel stand-in dials this machine's own loopback, as a same-machine remote would.
    const dial = async (_remote: unknown, host: string, port: number) => {
      const socket = connect(port, host);
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      return socket;
    };
    expect(await probeSharesLoopback(REMOTE, dial)).toBe(true);
  });

  it("is false when the remote machine answers connect_refused", async () => {
    const dial = async () => {
      throw new TunnelRefusedError("connect_refused", "Nothing listens there.");
    };
    expect(await probeSharesLoopback(REMOTE, dial)).toBe(false);
  });
});
