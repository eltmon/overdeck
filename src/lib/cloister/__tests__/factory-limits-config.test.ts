import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('budgets config (PAN-6517)', () => {
  let home: string;
  const savedHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6517-config-'));
    process.env.OVERDECK_HOME = home;
    vi.resetModules();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function loadConfig() {
    const config = await import('../config.js');
    config.clearCloisterConfigCache();
    return config.loadCloisterConfigSync();
  }

  it('loads [budgets] enforce and reserve_usd', async () => {
    writeFileSync(join(home, 'cloister.toml'), '[budgets]\nenforce = true\nreserve_usd = 5\n');
    const config = await loadConfig();
    expect(config.budgets).toEqual({ enforce: true, reserve_usd: 5 });
  });

  it('has no budgets and unchanged cost_limits without the section', async () => {
    writeFileSync(join(home, 'cloister.toml'), '[cost_limits]\nper_issue_usd = 40\n');
    const config = await loadConfig();
    expect(config.budgets).toBeUndefined();
    expect(config.cost_limits).toEqual({ per_issue_usd: 40 });
  });

  it('keeps a project budget block as the raw object', async () => {
    writeFileSync(
      join(home, 'projects.yaml'),
      `projects:\n  demo:\n    name: demo\n    path: ${join(home, 'demo')}\n    issue_prefix: DEMO\n    budget:\n      period: day\n      max_usd: 200\n      max_retries: 20\n`,
    );
    const { getProjectSync } = await import('../../projects.js');
    expect(getProjectSync('demo')?.budget).toEqual({ period: 'day', max_usd: 200, max_retries: 20 });
  });
});
