/**
 * The model catalog of OpenCode 2.x (PAN-7028). `opencode models` lost `--verbose` there and
 * prints ids only, so prices and effort levels come from the API of a short-lived
 * `opencode serve`. Overdeck starts that server itself, with a password of its own, and stops
 * it when the catalog is read; it never contacts a server OpenCode started.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_POLL_MS = 100;

/** The fields Overdeck reads from a `GET /api/model` row. */
export interface OpenCodeApiModel {
  readonly id: string;
  readonly providerID: string;
  readonly name?: string;
  readonly status?: string;
  readonly enabled?: boolean;
  readonly cost?: ReadonlyArray<{ readonly input?: number; readonly output?: number }>;
  readonly limit?: { readonly context?: number };
  readonly variants?: ReadonlyArray<{ readonly id: string }>;
}

export async function readOpenCodeApiModels(binary: string): Promise<OpenCodeApiModel[]> {
  const password = randomBytes(32).toString('hex');
  // `--stdio` prints the address as JSON and ties the server's life to its stdin.
  const child = spawn(binary, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, OPENCODE_PASSWORD: password },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  try {
    const url = await new Promise<string>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`opencode serve exited with code ${code} before it was ready`)));
      signal.addEventListener('abort', () => reject(new Error('opencode serve was not ready in time')), { once: true });
      createInterface({ input: child.stdout }).once('line', (line) => {
        try {
          resolve((JSON.parse(line) as { url: string }).url);
        } catch {
          reject(new Error('opencode serve did not print its address'));
        }
      });
    });
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    // The list is empty until OpenCode has loaded its providers.
    while (!signal.aborted) {
      const response = await fetch(new URL('/api/model', url), { headers: { authorization }, signal });
      if (!response.ok) throw new Error(`GET /api/model returned HTTP ${response.status}`);
      const { data } = (await response.json()) as { data: OpenCodeApiModel[] };
      if (data.length > 0) return data;
      await new Promise((resolve) => setTimeout(resolve, CATALOG_POLL_MS));
    }
    throw new Error('OpenCode listed no models');
  } finally {
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    child.kill();
  }
}
