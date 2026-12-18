import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-6679: pages-verify-build.sh polls a URL until its build-sha meta tag
// matches the SHA just deployed, or the attempt window runs out. A stub
// curl on PATH returns the Nth stashed HTML response for the Nth call (or
// exits 22 to simulate a fetch failure), so the test drives every path
// without a real network call or a real sleep (PAGES_VERIFY_INTERVAL_SECONDS=0).
const SCRIPT_SOURCE = new URL('../../../scripts/pages-verify-build.sh', import.meta.url);
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011121314';
const OLD_SHA = '0000000000000000000000000000000000000000';
const tempRoots: string[] = [];

const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
root="\${STUB_ROOT:?}"
echo "curl $*" >> "$root/calls.log"
counter_file="$root/curl-count"
count=0
if [ -f "$counter_file" ]; then
  count=$(cat "$counter_file")
fi
count=$((count + 1))
echo "$count" > "$counter_file"
response_file="$root/responses/$count.html"
if [ -f "$response_file" ]; then
  cat "$response_file"
  exit 0
fi
exit 22
`;

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pages-verify-build-'));
  tempRoots.push(root);
  return root;
}

function installStubCurl(root: string): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'curl'), CURL_STUB);
  chmodSync(join(bin, 'curl'), 0o755);
}

function writeResponse(root: string, n: number, sha: string): void {
  const dir = join(root, 'responses');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${n}.html`), `<html><head><meta name="build-sha" content="${sha}"></head></html>`);
}

function baseEnv(root: string): Record<string, string> {
  return {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    STUB_ROOT: root,
    PAGES_VERIFY_INTERVAL_SECONDS: '0',
  };
}

function runScript(args: string[], env: Record<string, string>): { ok: boolean; status: number; output: string } {
  try {
    const output = execFileSync('bash', [SCRIPT_SOURCE.pathname, ...args], {
      encoding: 'utf-8',
      env: { ...process.env, ...env },
    });
    return { ok: true, status: 0, output };
  } catch (error: any) {
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : 1,
      output: [error.stdout ?? '', error.stderr ?? ''].join('\n'),
    };
  }
}

function readCallsLog(root: string): string[] {
  try {
    return readFileSync(join(root, 'calls.log'), 'utf-8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('pages-verify-build.sh', () => {
  it('exits 0 on the first call when response 1 carries the right SHA', () => {
    const root = makeRoot();
    installStubCurl(root);
    writeResponse(root, 1, SHA);

    const result = runScript(['https://example.test/report/', SHA], baseEnv(root));

    expect(result.status).toBe(0);
    expect(result.output).toContain(`serves ${SHA} (attempt 1/60)`);
    expect(readCallsLog(root)).toHaveLength(1);
  });

  it('retries through mismatches and exits 0 after exactly 3 curl calls', () => {
    const root = makeRoot();
    installStubCurl(root);
    writeResponse(root, 1, OLD_SHA);
    writeResponse(root, 2, OLD_SHA);
    writeResponse(root, 3, SHA);

    const result = runScript(['https://example.test/report/', SHA], baseEnv(root));

    expect(result.status).toBe(0);
    expect(result.output).toContain(`serves ${SHA} (attempt 3/60)`);
    expect(readCallsLog(root)).toHaveLength(3);
  });

  it('exits 1 after PAGES_VERIFY_ATTEMPTS calls when every response is stale', () => {
    const root = makeRoot();
    installStubCurl(root);
    for (let n = 1; n <= 4; n++) {
      writeResponse(root, n, OLD_SHA);
    }

    const result = runScript(['https://example.test/report/', SHA], { ...baseEnv(root), PAGES_VERIFY_ATTEMPTS: '4' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(1);
    expect(result.output).toContain('never served build');
    expect(readCallsLog(root)).toHaveLength(4);
  });

  it('counts a fetch failure as an attempt and keeps going', () => {
    const root = makeRoot();
    installStubCurl(root);
    // No responses/1.html, so the stub curl exits 22 on the first call.
    writeResponse(root, 2, SHA);

    const result = runScript(['https://example.test/report/', SHA], baseEnv(root));

    expect(result.status).toBe(0);
    expect(result.output).toContain('attempt 1/60: https://example.test/report/ serves fetch failed');
    expect(result.output).toContain(`serves ${SHA} (attempt 2/60)`);
    expect(readCallsLog(root)).toHaveLength(2);
  });

  it('exits 2 for a bad SHA argument without calling curl', () => {
    const root = makeRoot();
    installStubCurl(root);
    writeResponse(root, 1, SHA);

    const result = runScript(['https://example.test/report/', 'not-a-sha'], baseEnv(root));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(2);
    expect(result.output).toContain('not a 40-character lowercase commit SHA');
    expect(readCallsLog(root)).toHaveLength(0);
  });
});
