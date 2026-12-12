import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { spawn } from 'node:child_process';
import { PostHog } from 'posthog-node';
import {
  createDetachedPostHogFetch,
  DETACHED_SEND_SCRIPT,
} from '../../../../src/lib/telemetry/detached-fetch.js';

type FetchArgs = Parameters<ReturnType<typeof createDetachedPostHogFetch>>;

const REAL_CHILD_TIMEOUT_MS = 20_000;
const WAIT = { timeout: 15_000, interval: 50 };

function fakeChild() {
  const on = vi.fn();
  const unref = vi.fn();
  return { on, unref };
}

function spawnSpy(child = fakeChild()) {
  return { child, spawnChild: vi.fn(() => child) as unknown as typeof spawn & ReturnType<typeof vi.fn> };
}

function realFetchSpy() {
  return vi.fn(async () => ({ status: 204, text: async () => '', json: async () => ({}) }));
}

function batchOptions(body = '{"api_key":"phc_test","batch":[]}'): FetchArgs[1] {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
}

function outboxFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe('createDetachedPostHogFetch (PAN-6443)', () => {
  let root: string;
  let outbox: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-6443-outbox-'));
    outbox = join(root, 'telemetry-outbox');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('writes an exit-time capture batch to the outbox and hands it to a detached child', async () => {
    const { child, spawnChild } = spawnSpy();
    const realFetch = realFetchSpy();
    const send = createDetachedPostHogFetch({ isExiting: () => true, outboxDir: () => outbox, spawnChild, realFetch });
    const options = batchOptions();

    const response = await send('https://example.test/batch/', options);

    expect(response.status).toBe(200);
    expect(realFetch).not.toHaveBeenCalled();
    const files = outboxFiles(outbox);
    expect(files).toHaveLength(1);
    const file = join(outbox, files[0]!);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      url: 'https://example.test/batch/',
      headers: options.headers,
      body: options.body,
    });
    expect(spawnChild).toHaveBeenCalledWith(
      process.execPath,
      ['-e', DETACHED_SEND_SCRIPT, file],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    expect(child.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(child.unref).toHaveBeenCalled();
  });

  it('uses the real fetch for non-batch requests, non-string bodies and every request before exit', async () => {
    const { spawnChild } = spawnSpy();
    const realFetch = realFetchSpy();
    let exiting = true;
    const send = createDetachedPostHogFetch({ isExiting: () => exiting, outboxDir: () => outbox, spawnChild, realFetch });

    await send('https://example.test/flags/?v=2', batchOptions());
    await send('https://example.test/batch/', {
      method: 'POST',
      headers: {},
      body: new Uint8Array([1, 2, 3]) as unknown as string,
    });
    exiting = false;
    await send('https://example.test/batch/', batchOptions());

    expect(realFetch).toHaveBeenCalledTimes(3);
    expect(spawnChild).not.toHaveBeenCalled();
    expect(outboxFiles(outbox)).toEqual([]);
  });

  it('falls back to the real fetch and removes the outbox file when spawning throws', async () => {
    const spawnChild = vi.fn(() => {
      throw new Error('EAGAIN');
    }) as unknown as typeof spawn;
    const realFetch = realFetchSpy();
    const send = createDetachedPostHogFetch({ isExiting: () => true, outboxDir: () => outbox, spawnChild, realFetch });
    const options = batchOptions();

    const response = await send('https://example.test/batch/', options);

    expect(response.status).toBe(204);
    expect(realFetch).toHaveBeenCalledWith('https://example.test/batch/', options);
    expect(outboxFiles(outbox)).toEqual([]);
  });

  it('creates the outbox file 0600 inside a 0700 directory', async () => {
    const { spawnChild } = spawnSpy();
    const send = createDetachedPostHogFetch({
      isExiting: () => true,
      outboxDir: () => outbox,
      spawnChild,
      realFetch: realFetchSpy(),
    });

    await send('https://example.test/batch/', batchOptions());

    const file = join(outbox, outboxFiles(outbox)[0]!);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(outbox).mode & 0o777).toBe(0o700);
    }
  });

  describe('with a real child process', () => {
    let server: Server;
    const received: string[] = [];

    beforeEach(async () => {
      received.length = 0;
      server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          received.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"status":1}');
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('delivers the batch and empties the outbox', async () => {
      const port = (server.address() as AddressInfo).port;
      const send = createDetachedPostHogFetch({ isExiting: () => true, outboxDir: () => outbox, realFetch: realFetchSpy() });
      const body = '{"api_key":"phc_test","batch":[{"event":"pan6443_child"}]}';

      const response = await send(`http://127.0.0.1:${port}/batch/`, batchOptions(body));

      expect(response.status).toBe(200);
      await vi.waitFor(() => {
        expect(received).toContain(body);
        expect(outboxFiles(outbox)).toEqual([]);
      }, WAIT);
    }, REAL_CHILD_TIMEOUT_MS);
  });

  it('receives a string-body /batch/ POST from the real posthog-node capture path', async () => {
    const { spawnChild } = spawnSpy();
    const client = new PostHog('phc_test', {
      host: 'https://example.test',
      fetch: createDetachedPostHogFetch({
        isExiting: () => true,
        outboxDir: () => outbox,
        spawnChild,
        realFetch: realFetchSpy(),
      }),
      disableCompression: true,
    });

    client.capture({ distinctId: 'd', event: 'pan6443_probe' });
    await client.shutdown();

    expect(spawnChild).toHaveBeenCalledTimes(1);
    const files = outboxFiles(outbox);
    expect(files).toHaveLength(1);
    const request = JSON.parse(readFileSync(join(outbox, files[0]!), 'utf8')) as { body: string };
    expect((JSON.parse(request.body) as { batch: Array<{ event: string }> }).batch[0]!.event).toBe('pan6443_probe');
  });
});
