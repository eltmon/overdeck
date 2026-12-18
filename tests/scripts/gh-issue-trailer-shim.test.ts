/**
 * The gh-issue-trailer-hook shell shim (PAN-6079). The bundle beside it is
 * build output that a writer skips when it is not built, so the shim must exit
 * quietly without it instead of failing every Bash tool call.
 */
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SHIM = resolve(__dirname, '../../sync-sources/hooks/gh-issue-trailer-hook');

/** Run `bash <scriptPath>` with `stdin`; a shim that exits before reading stdin makes the write EPIPE. */
function runShim(scriptPath: string, stdin: string): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('bash', [scriptPath]);
    let stdout = '';
    let code: number | null = null;
    let open = 2;
    const settle = () => {
      open -= 1;
      if (open === 0) resolvePromise({ stdout, code });
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (exitCode) => { code = exitCode; settle(); });
    child.stdin.on('error', () => { /* EPIPE: the exit code is the answer */ });
    child.stdin.on('close', settle);
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe('gh-issue-trailer-hook shim (PAN-6079)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'trailer-shim-'));
    await copyFile(SHIM, join(dir, 'gh-issue-trailer-hook'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('exits 0 and prints nothing when the bundle is not beside it', async () => {
    const result = await runShim(join(dir, 'gh-issue-trailer-hook'), '{}');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('runs the bundle when it is beside it', async () => {
    await writeFile(join(dir, 'gh-issue-trailer-hook.js'), 'process.stdout.write("ran");\n');
    const result = await runShim(join(dir, 'gh-issue-trailer-hook'), '{}');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('ran');
  });
});
