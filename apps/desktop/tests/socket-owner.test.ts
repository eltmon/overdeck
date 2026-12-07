import { describe, expect, it } from "vitest";

import { connectionOwner, isOwnConnection, lsofConnectionOwner } from "../src/browser/socket-owner";

// PAN-6050 WI-18 (D-13): a listener serves only this OS user's clients.

// Client 127.0.0.1:51000 -> listener 127.0.0.1:40000; uid in the 8th column.
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (uid: number) => `   1: 0100007F:C738 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1`;
const SOCKET = { remoteAddress: "127.0.0.1", remotePort: 51000, localAddress: "127.0.0.1", localPort: 40000 };

describe("socket owner (ac2)", () => {
  it("refuses a connection whose /proc/net/tcp uid differs from this user", async () => {
    const tables = new Map([["/proc/net/tcp", `${HEADER}\n${row(1001)}`]]);
    expect(await isOwnConnection(SOCKET, { platform: "linux", uid: 1000, readTable: async (path) => tables.get(path) ?? "" })).toBe(false);
  });

  it("accepts this user's connection, also as an IPv4-mapped tcp6 row", async () => {
    const v4 = { "/proc/net/tcp": `${HEADER}\n${row(1000)}` } as Record<string, string>;
    expect(await isOwnConnection(SOCKET, { platform: "linux", uid: 1000, readTable: async (path) => v4[path] ?? "" })).toBe(true);
    const mapped = `   2: 0000000000000000FFFF00000100007F:C738 0000000000000000FFFF00000100007F:9C40 01 0:0 0:0 0 1000 0 1 1`;
    expect(connectionOwner([`${HEADER}\n${mapped}`], { address: "127.0.0.1", port: 51000 }, { address: "127.0.0.1", port: 40000 })).toBe(1000);
  });

  it("refuses when no row matches or the socket has no addresses", async () => {
    expect(await isOwnConnection(SOCKET, { platform: "linux", uid: 1000, readTable: async () => HEADER })).toBe(false);
    expect(await isOwnConnection({}, { platform: "linux", uid: 1000, readTable: async () => "" })).toBe(false);
  });

  it("reads lsof on macOS and has no check on Windows", async () => {
    const output = "p4242\nu501\nn127.0.0.1:51000->127.0.0.1:40000\n";
    expect(lsofConnectionOwner(output, { address: "127.0.0.1", port: 51000 }, { address: "127.0.0.1", port: 40000 })).toBe(501);
    expect(await isOwnConnection(SOCKET, { platform: "darwin", uid: 501, lsof: async () => output })).toBe(true);
    expect(await isOwnConnection(SOCKET, { platform: "darwin", uid: 502, lsof: async () => output })).toBe(false);
    expect(await isOwnConnection(SOCKET, { platform: "win32", uid: undefined })).toBe(true);
  });
});
