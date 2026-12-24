/** PAN-7249: one upgrade listener, the first route that takes a request wins, Effect's listener is the fallback. */
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { atPath, onUpgrade, requestPathname, upgradeFallbackCount, upgradeRouteNames } from '../upgrade-dispatcher.js';

let server: Server;
let port: number;

beforeEach(async () => {
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));

function upgrade(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => { answer += chunk.toString(); });
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
    socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  });
}

const answers = (text: string) => (_request: unknown, socket: { end(text: string): void }) => socket.end(text);

describe('the upgrade dispatcher', () => {
  it('gives each upgrade to one handler only, whatever the number of routes', async () => {
    const effect = vi.fn(answers('effect'));
    for (let index = 0; index < 20; index += 1) onUpgrade(server, { name: `r${index}`, takes: atPath(`/r${index}`), handle: answers(`r${index}`) });
    onUpgrade(server, { name: 'late', takes: atPath('/r3'), handle: answers('late') });
    expect(upgradeFallbackCount(server)).toBe(0);
    server.on('upgrade', effect as never);
    expect(upgradeFallbackCount(server)).toBe(1);

    expect(server.listenerCount('upgrade')).toBe(1);
    expect(upgradeRouteNames(server)).toHaveLength(21);
    expect(await upgrade('/r3?x=1')).toBe('r3');
    expect(effect).not.toHaveBeenCalled();
    expect(await upgrade('/other')).toBe('effect');
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('answers 503 while no fallback is attached', async () => {
    onUpgrade(server, { name: 'one', takes: atPath('/one'), handle: answers('one') });
    expect(await upgrade('/other')).toMatch(/^HTTP\/1\.1 503 .*Retry-After: 5/s);
  });

  it('passes other events through', () => {
    onUpgrade(server, { name: 'one', takes: () => false, handle: answers('one') });
    const listener = vi.fn();
    server.on('checkContinue', listener);
    server.emit('checkContinue');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('reads no path from an invalid target', () => {
    expect(requestPathname({ url: '//' } as never)).toBe('');
    expect(requestPathname({ url: '/ws/x?y=1' } as never)).toBe('/ws/x');
  });
});
