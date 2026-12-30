/** PAN-8103: CLIProxy arrives without curl, and a bad download keeps the installed binary. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

let root: string;
let cliproxy: typeof import('../../src/lib/cliproxy.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-8103-cliproxy-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.resetModules();
  cliproxy = await import('../../src/lib/cliproxy.js');
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('installs the checked archive and refuses one with a wrong sha256', async () => {
  const binary = cliproxy.getCliproxyBinary();
  expect(binary.startsWith(root)).toBe(true);
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, 'the installed one');

  const pack = join(root, 'pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'cli-proxy-api'), '#!/bin/sh\necho new\n');
  chmodSync(join(pack, 'cli-proxy-api'), 0o755);
  execFileSync('tar', ['-czf', join(root, 'a.tar.gz'), '-C', pack, '.']);
  const bytes = readFileSync(join(root, 'a.tar.gz'));
  const asset = { url: 'https://cliproxy.invalid/a.tar.gz', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), archive: 'tar.gz' as const, links: { cliproxy: 'cli-proxy-api' } };
  const fetchImpl: typeof fetch = async () => new Response(new Uint8Array(bytes));

  await expect(cliproxy.installCliproxy(true, { asset: { ...asset, sha256: '0'.repeat(64) }, fetchImpl })).rejects.toThrow(/nothing was installed/);
  expect(readFileSync(binary, 'utf8')).toBe('the installed one');

  await cliproxy.installCliproxy(true, { asset, fetchImpl });
  expect(execFileSync(binary, { encoding: 'utf8' })).toBe('new\n');
  expect(readdirSync(join(root, 'home', 'cliproxy')).filter((name) => name.startsWith('tmp'))).toEqual([]);
});
