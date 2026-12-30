import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { checkDeployedHooksDrift, missingHookNode } from '../doctor-hooks-drift.js';

type PlanItem = { name: string; status: 'new' | 'updated' | 'current' };

const current = (name: string): PlanItem => ({ name, status: 'current' });
const updated = (name: string): PlanItem => ({ name, status: 'updated' });

describe('checkDeployedHooksDrift (PAN-3327)', () => {
  it('passes when every deployed hook matches the sync source tree', () => {
    const result = checkDeployedHooksDrift([current('codex-notify-hook'), current('overdeck-hook.cjs')], [], null);

    expect(result.status).toBe('ok');
    expect(result.message).toContain('2 hooks match');
    expect(result.fix).toBeUndefined();
  });

  it('warns and names the drifted hooks so a silent no-op sync is visible', () => {
    const result = checkDeployedHooksDrift([
      updated('agent-isolation-guard'),
      current('overdeck-hook.cjs'),
    ], [], null);

    expect(result.status).toBe('warn');
    expect(result.message).toContain('1/2 deployed hooks differ');
    expect(result.message).toContain('agent-isolation-guard');
    expect(result.fix).toBeDefined();
  });

  it('truncates a long drift list rather than printing every hook', () => {
    const plan = Array.from({ length: 8 }, (_, index) => updated(`hook-${index}`));

    const result = checkDeployedHooksDrift(plan, [], null);

    expect(result.message).toContain('8/8 deployed hooks differ');
    expect(result.message).toContain('+3 more');
    expect(result.message).not.toContain('hook-7');
  });

  it('warns when there are no hook sources to compare against', () => {
    const result = checkDeployedHooksDrift([], [], null);

    expect(result.status).toBe('warn');
    expect(result.message).toContain('No hook sources found');
  });
});

describe('checkDeployedHooksDrift warns about unbuilt hook bundles (PAN-6079)', () => {
  it('warns, naming the bundle and how to build it', () => {
    const result = checkDeployedHooksDrift([current('codex-notify-hook')], ['record-cost-event.js'], null);

    expect(result.status).toBe('warn');
    expect(result.message).toContain('record-cost-event.js');
    expect(result.message).toContain('not built');
    expect(result.fix).toContain('npm run build');
  });

  it('stays ok when every bundle is built and every hook is current', () => {
    const result = checkDeployedHooksDrift([current('codex-notify-hook')], [], null);

    expect(result.status).toBe('ok');
  });
});

describe('a registered Node that is gone (PAN-8130)', () => {
  it('is named, with pan sync as the fix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-node-gone-'));
    const settings = join(dir, 'settings.json');
    try {
      const put = (node: string) => writeFileSync(settings, JSON.stringify({
        hooks: { Stop: [{ matcher: '.*', hooks: [{ type: 'command', command: `N='${node}'; [ -x "$N" ] || N=node; exec "$N" '${dir}/bin/overdeck-hook.cjs' Stop` }] }] },
      }));
      expect(missingHookNode(settings, join(dir, 'bin'))).toBeNull();
      put(process.execPath);
      expect(missingHookNode(settings, join(dir, 'bin'))).toBeNull();
      put('/gone/node');
      expect(missingHookNode(settings, join(dir, 'bin'))).toBe('/gone/node');
      expect(checkDeployedHooksDrift([current('overdeck-hook.cjs')], [], '/gone/node')).toMatchObject({ status: 'warn', message: expect.stringContaining('/gone/node'), fix: 'Run: pan sync' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
