/**
 * PAN-6944: a spanning issue's post-merge transition runs once, under a
 * per-issue lock, and never again once the tracker reports the issue closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { runSpanningClosure } = await import('../../../../src/lib/cloister/member-closure.js');
const { issueMembersPath } = await import('../../../../src/lib/workspace-manager/issue-members.js');

let root: string;

function writeRecord(keys: string[]): void {
  mkdirSync(join(root, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1,
    issue: 'SVC-42',
    home: keys[0],
    members: keys.map((key) => ({ key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' })),
  }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'member-closure-'));
  vi.stubEnv('OVERDECK_HOME', root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('spanning closure', () => {
  it('runs an ordinary transition without reading the tracker', async () => {
    const transition = vi.fn(async () => {});
    const read = vi.fn(async () => ({ open: false }));
    expect(await runSpanningClosure('SVC-42', transition, read)).toBe(true);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('closes a spanning issue once across racing and retried runs', async () => {
    writeRecord(['service', 'deploy']);
    let open = true;
    const transition = vi.fn(async () => { open = false; });
    const read = async () => ({ open });
    const results = await Promise.all([runSpanningClosure('SVC-42', transition, read), runSpanningClosure('SVC-42', transition, read)]);
    expect(results.sort()).toEqual([false, true]);
    expect(await runSpanningClosure('SVC-42', transition, read)).toBe(false);
    expect(transition).toHaveBeenCalledTimes(1);
  });

  it('never repeats a transition the tracker shows by its verifying-on-main label, as after a restart', async () => {
    writeRecord(['service', 'deploy']);
    const transition = vi.fn(async () => {});
    expect(await runSpanningClosure('SVC-42', transition, async () => ({ open: true, labels: ['verifying-on-main'] }))).toBe(false);
    expect(transition).not.toHaveBeenCalled();
  });

  it('retries a failed transition after reading the tracker again', async () => {
    writeRecord(['service', 'deploy']);
    const read = vi.fn(async () => ({ open: true }));
    const transition = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(undefined);
    await expect(runSpanningClosure('SVC-42', transition, read)).rejects.toThrow('timeout');
    expect(await runSpanningClosure('SVC-42', transition, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
