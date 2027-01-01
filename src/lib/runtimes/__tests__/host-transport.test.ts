import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  hostDisplayName,
  hostEndpoint,
  hostLabel,
  hostLaunchErrorFile,
  hostSessionIdFile,
  hostSocketPath,
  hostTokenFile,
  hostTransportFor,
  listenOnHostSocket,
} from '../host-transport.js';

describe('hostTransportFor (PAN-3668 WI-6, D5)', () => {
  it.each([
    ['acp', 'acp'],
    ['opencode', 'acp'],
    ['prime-agent', 'prime-agent'],
  ] as const)('maps %s to the %s transport', (harness, transport) => {
    expect(hostTransportFor(harness)).toBe(transport);
  });

  it.each(['claude-code', 'codex', 'ohmypi', 'kimi-code', 'muse', 'nope', '', null, undefined])(
    'returns null for %s',
    (harness) => {
      expect(hostTransportFor(harness)).toBeNull();
    },
  );
});

describe('host transport file names', () => {
  it('keeps the ACP names byte-identical', () => {
    expect(hostSocketPath('agent-1', 'acp', '/home/op/.overdeck')).toBe('/home/op/.overdeck/sockets/acp-agent-1.sock');
    expect(hostTokenFile('acp')).toBe('acp-token');
    expect(hostSessionIdFile('acp')).toBe('acp-session-id');
    expect(hostLaunchErrorFile('acp')).toBe('acp-launch-error');
    expect(hostDisplayName('acp')).toBe('ACP');
    expect(hostLabel('acp')).toBe('ACP host');
  });

  it('names the Prime Agent files with the prime-agent prefix', () => {
    expect(hostSocketPath('agent-1', 'prime-agent', '/home/op/.overdeck')).toBe('/home/op/.overdeck/sockets/prime-agent-agent-1.sock');
    expect(hostTokenFile('prime-agent')).toBe('prime-agent-token');
    expect(hostSessionIdFile('prime-agent')).toBe('prime-agent-session-id');
    expect(hostLaunchErrorFile('prime-agent')).toBe('prime-agent-launch-error');
    expect(hostDisplayName('prime-agent')).toBe('Prime Agent');
    expect(hostLabel('prime-agent')).toBe('Prime Agent host');
  });
});

describe('the address of a host (PAN-8321)', () => {
  it('gives the named pipe on Windows and the path elsewhere', () => {
    const path = 'C:\\Users\\op\\.overdeck\\sockets\\acp-agent-1.sock';
    expect(hostEndpoint(path, 'win32')).toBe(`\\\\.\\pipe\\${path}`);
    expect(hostEndpoint('/home/op/acp-agent-1.sock', 'linux')).toBe('/home/op/acp-agent-1.sock');
    expect(hostEndpoint('/Users/op/acp-agent-1.sock', 'darwin')).toBe('/Users/op/acp-agent-1.sock');
  });

  it('writes the marker file and listens on the pipe on win32', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-host-'));
    try {
      const socketPath = join(home, 'acp-agent-1.sock');
      const listen = vi.fn((_address: string, listening: () => void) => {
        expect(existsSync(socketPath)).toBe(false);
        listening();
      });
      const server = { listen, once: vi.fn(), off: vi.fn() } as unknown as Server;
      await listenOnHostSocket(server, socketPath, 'win32');
      expect(listen.mock.calls.map(([address]) => address)).toEqual([`\\\\.\\pipe\\${socketPath}`]);
      expect(readFileSync(socketPath, 'utf8')).toBe('');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves no marker file when the pipe is refused', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-host-'));
    try {
      const socketPath = join(home, 'acp-agent-1.sock');
      let refuse: (error: Error) => void = () => {};
      const server = {
        once: (_event: string, listener: (error: Error) => void) => { refuse = listener; },
        off: vi.fn(),
        listen: () => refuse(new Error('EADDRINUSE')),
      } as unknown as Server;
      await expect(listenOnHostSocket(server, socketPath, 'win32')).rejects.toThrow('EADDRINUSE');
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('listens on the path with mode 0600 elsewhere', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-host-'));
    const server = createServer();
    try {
      const socketPath = join(home, 'acp-agent-1.sock');
      await listenOnHostSocket(server, socketPath, 'linux');
      expect(server.address()).toBe(socketPath);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(home, { recursive: true, force: true });
    }
  });
});
