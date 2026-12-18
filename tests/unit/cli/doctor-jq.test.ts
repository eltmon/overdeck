import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkJq } from '../../../src/cli/commands/doctor-jq.js';
import { describeJqState, JQ_MISSING_FIX, managedJqPath, probeJq } from '../../../src/lib/prereqs/jq.js';

const dirsToClean: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pan-doctor-jq-test-'));
  dirsToClean.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirsToClean.length) {
    const dir = dirsToClean.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('checkJq (PAN-6656)', () => {
  it('case 1: jq on PATH reports one ok row with the version message', async () => {
    const onPathDir = await makeDir();
    await writeFile(join(onPathDir, 'jq'), '#!/bin/sh\necho jq-1.8.1\n', { mode: 0o755 });
    const deps = { pathEnv: onPathDir, binDir: await makeDir(), runVersion: async () => 'jq-1.8.1\n' };

    const rows = await checkJq(deps);

    expect(rows).toEqual([{ name: 'jq', status: 'ok', message: 'installed (jq-1.8.1)' }]);
  });

  it('case 2: a managed jq only reports one ok row mentioning PATH', async () => {
    const binDir = await makeDir();
    await writeFile(managedJqPath(binDir), '#!/bin/sh\necho jq-1.8.1\n', { mode: 0o755 });
    const deps = { pathEnv: '', binDir, runVersion: async () => 'jq-1.8.1\n' };

    const rows = await checkJq(deps);

    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('ok');
    expect(rows[0].message).toContain('agent launches put this directory on PATH');
  });

  it('case 3: a missing jq warns with the pan install fix', async () => {
    const deps = { pathEnv: '', binDir: await makeDir() };

    const rows = await checkJq(deps);

    expect(rows).toEqual([{ name: 'jq', status: 'warn', message: 'not found', fix: JQ_MISSING_FIX }]);
  });

  it('case 4: for each state, the row equals describeJqState(probeJq(deps))', async () => {
    const onPathDir = await makeDir();
    await writeFile(join(onPathDir, 'jq'), '#!/bin/sh\necho jq-1.8.1\n', { mode: 0o755 });
    const managedDir = await makeDir();
    await writeFile(managedJqPath(managedDir), '#!/bin/sh\necho jq-1.8.1\n', { mode: 0o755 });
    const emptyDir = await makeDir();

    const scenarios = [
      { pathEnv: onPathDir, binDir: emptyDir, runVersion: async () => 'jq-1.8.1\n' },
      { pathEnv: '', binDir: managedDir, runVersion: async () => 'jq-1.8.1\n' },
      { pathEnv: '', binDir: emptyDir },
    ];

    for (const deps of scenarios) {
      const state = await probeJq(deps);
      const line = describeJqState(state);
      const rows = await checkJq(deps);
      expect(rows).toEqual([{ name: 'jq', status: line.ok ? 'ok' : 'warn', message: line.message, ...(line.fix ? { fix: line.fix } : {}) }]);
    }
  });
});
