/**
 * PAN-6152 WI-14: find pstack by its author, toggle one of its skills, and check what the next
 * launch mounts.
 *
 * `npm run build` first: the fixture serves the *built* frontend out of `dist` and runs the *built*
 * server, and the launch check runs the built CLI (`dist/cli/index.js`).
 *
 * Isolated only: the dashboard runs on a throwaway `OVERDECK_HOME` (and a throwaway `HOME`) seeded
 * with a registered, already-cached `pstack` pack, in its own browser context. Nothing here reaches
 * the operator's live dashboard, config or network: the pack cache is written by hand, so no git
 * fetch runs.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, expect } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const CLI = join(REPO_ROOT, 'dist/cli/index.js');
const COMMIT = 'ae5650febf4320793844c12c4adaa937f417f8da';
const SKILLS = ['poteto-mode', 'reflect', 'unslop'];
const SHOT_DIR = 'test-results/pan-6152';

let root: string;
let home: string;
let userHome: string;
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);

/** A registered pstack at COMMIT, cached in the claude-plugin layout `listPackCatalog` reads. */
function seedHome(): void {
  writeFileSync(
    join(home, 'config.yaml'),
    `skills:\n  packs:\n    pstack:\n      url: https://github.com/eltmon/plugins\n      ref: ${COMMIT}\n      commit: ${COMMIT}\n`,
  );
  const plugin = join(home, 'packs', 'pstack', COMMIT, 'harness', 'pstack', 'claude-code');
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"pstack"}\n');
  for (const name of SKILLS) {
    mkdirSync(join(plugin, 'skills', name), { recursive: true });
    writeFileSync(join(plugin, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nBody.\n`);
  }
}

/** Runs `pan skills launch-settings` on the fixture home; the plugin link's target, or null when it links nothing. */
async function launchMountTarget(linkName: string): Promise<string | null> {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run npm run build first`);
  const cwd = join(root, 'launch-cwd');
  mkdirSync(cwd, { recursive: true });
  const link = join(home, 'launch', linkName, 'skill-packs');
  await execFileAsync(
    'node',
    [CLI, 'skills', 'launch-settings', '--harness', 'claude-code', '--cwd', cwd, '--plugin-link', link],
    { env: { ...process.env, OVERDECK_HOME: home, HOME: userHome }, timeout: 60_000 },
  );
  try {
    return realpathSync(link);
  } catch {
    return null; // No pack skill on: the launch links no mount.
  }
}

/** The skill dir names the mount holds for a pack, or [] when the pack is not mounted. */
function mountedSkills(target: string | null, pack: string): string[] {
  if (target === null) return [];
  const dir = join(target, pack, 'skills');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-6152-e2e-'));
  home = join(root, 'overdeck-home');
  userHome = join(root, 'user-home');
  mkdirSync(home);
  mkdirSync(userHome);
  seedHome();
  dashboard = await startIsolatedDashboard({ home, env: { HOME: userHome } });
});

test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true });
});

test('searching poteto finds pstack, and its unslop switch decides the next launch mount', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${dashboard!.baseUrl}/skills`, { waitUntil: 'domcontentloaded' });

  const search = page.getByRole('searchbox', { name: 'Filter skills' });
  await expect(search).toBeVisible({ timeout: 30_000 });

  // AC-3: the author finds the whole pack.
  await search.fill('poteto');
  const pstack = page.locator('[data-pack="pstack"]');
  await expect(pstack).toBeVisible({ timeout: 30_000 });
  for (const name of SKILLS) await expect(page.locator(`[data-pack-skill="pstack/${name}"]`)).toBeVisible();
  await expect(pstack).toContainText('by poteto');
  mkdirSync(SHOT_DIR, { recursive: true });
  await pstack.screenshot({ path: join(SHOT_DIR, 'poteto-search.png') });

  // Turn unslop on: the switch flips at once, and the save finishes.
  await search.fill('unslop');
  const toggle = page.getByRole('switch', { name: 'pstack/unslop global' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 2_000 });
  await expect(page.getByText('Saving…')).toHaveCount(0, { timeout: 30_000 });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('live-load-notice')).toBeVisible();
  await page.getByTestId('skill-packs-global').screenshot({ path: join(SHOT_DIR, 'unslop-on.png') });

  const onTarget = await launchMountTarget('pw-6152-on');
  expect(onTarget).not.toBeNull();
  expect(existsSync(join(onTarget!, 'pstack', 'skills', 'unslop', 'SKILL.md'))).toBe(true);
  expect(mountedSkills(onTarget, 'pstack')).toEqual(['unslop']);

  // Turn it off again: the next launch mounts no unslop.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 2_000 });
  await expect(page.getByText('Saving…')).toHaveCount(0, { timeout: 30_000 });

  const offTarget = await launchMountTarget('pw-6152-off');
  expect(mountedSkills(offTarget, 'pstack')).not.toContain('unslop');

  await context.close();
});
