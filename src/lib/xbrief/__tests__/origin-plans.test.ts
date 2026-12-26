/**
 * Plans that are only on origin's default branch (PAN-7198). The repository
 * cases use real temp git repos with the global git config isolated; the cache
 * case injects the git runner, so its fake timers never gate real I/O.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetOriginSpecsForTests,
  listOriginSpecs,
  ORIGIN_SPECS_CACHE_TTL_MS,
  readOriginPlan,
} from '../origin-plans.js';

const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';
const SPEC_TEXT = `${JSON.stringify({
  xBRIEFInfo: { version: '0.8', created: '2026-12-23T00:00:00Z' },
  plan: { id: 'pan-1', title: 'Plan', status: 'proposed', items: [{ id: 'x', title: 'Item x', status: 'pending' }] },
}, null, 2)}\n`;
const CONTINUE_TEXT = JSON.stringify({ version: '1', issueId: 'PAN-1', items: { x: { status: 'completed' }, 'x.ac1': { status: 'completed' }, y: {} } });

let root: string;
/** The checkout that lags behind: it has fetched the remote branch and not merged it. */
let checkout: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.email', 'test@overdeck.local');
  git(path, 'config', 'user.name', 'Overdeck Test');
  git(path, 'config', 'commit.gpgsign', 'false');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
}

/** Commits the files on origin's main from another clone, then fetches in the lagging checkout. */
function pushToOrigin(files: Record<string, string>): void {
  const other = join(root, 'other');
  initRepo(other);
  git(other, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(other, 'fetch', '-q', 'origin');
  git(other, 'reset', '-q', '--hard', 'origin/main');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(other, rel)), { recursive: true });
    writeFileSync(join(other, rel), content, 'utf8');
  }
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'plan');
  git(other, 'push', '-q', 'origin', 'main');
  git(checkout, 'fetch', '-q', 'origin');
}

beforeEach(() => {
  _resetOriginSpecsForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'origin-plans-')));
  checkout = join(root, 'checkout');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  initRepo(checkout);
  git(checkout, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(checkout, 'push', '-q', '-u', 'origin', 'main');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('plans on the remote default branch', () => {
  it('lists and reads a spec that is only on origin, with its recorded statuses', async () => {
    pushToOrigin({ [SPEC]: SPEC_TEXT, '.pan/continues/PAN-1.xbrief.json': CONTINUE_TEXT });

    expect(await listOriginSpecs(checkout)).toEqual(new Map([['PAN-1', SPEC]]));
    const plan = await readOriginPlan(checkout, 'pan-1');
    expect(plan?.text).toBe(SPEC_TEXT);
    expect(plan?.doc.plan.title).toBe('Plan');
    expect(plan?.statuses).toEqual({ x: 'completed', 'x.ac1': 'completed' });
  });

  it('uses the first spec in name order and reports no statuses without a continue file', async () => {
    pushToOrigin({ '.pan/specs/2026-12-24-PAN-1-later.xbrief.json': SPEC_TEXT, [SPEC]: SPEC_TEXT });

    expect((await listOriginSpecs(checkout))?.get('PAN-1')).toBe(SPEC);
    expect((await readOriginPlan(checkout, 'PAN-1'))?.statuses).toEqual({});
  });

  it('answers null for a spec that is not a plan, and an empty list for a branch without specs', async () => {
    expect(await listOriginSpecs(checkout)).toEqual(new Map());
    expect(await readOriginPlan(checkout, 'PAN-1')).toBeNull();

    _resetOriginSpecsForTests();
    pushToOrigin({ [SPEC]: '{}' });
    expect(await readOriginPlan(checkout, 'PAN-1')).toBeNull();
  });

  it('answers null in a folder without a repository, and in a repository without a remote', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const local = join(root, 'local');
    initRepo(local);

    for (const folder of [plain, local, join(root, 'absent')]) {
      expect(await listOriginSpecs(folder)).toBeNull();
      expect(await readOriginPlan(folder, 'PAN-1')).toBeNull();
    }
  });

  it('runs git once for the listings of one minute, also when git fails', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => `${SPEC}\0`);
    await Promise.all([listOriginSpecs('/repo', run), listOriginSpecs('/repo', run)]);
    await vi.advanceTimersByTimeAsync(ORIGIN_SPECS_CACHE_TTL_MS - 1);
    expect((await listOriginSpecs('/repo', run))?.get('PAN-1')).toBe(SPEC);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    run.mockRejectedValue(new Error('timeout'));
    expect(await listOriginSpecs('/repo', run)).toBeNull();
    expect(await listOriginSpecs('/repo', run)).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
