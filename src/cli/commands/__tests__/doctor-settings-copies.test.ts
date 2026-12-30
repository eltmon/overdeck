/** PAN-8064: the `pan doctor` row about settings files in workspaces. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../lib/projects.js';
import { checkSettingsCopies } from '../doctor-settings-copies.js';

let root: string;
let workspace: string;

function put(path: string, content: string, seconds: number): string {
  const file = join(workspace, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, seconds, seconds);
  return file;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'doctor-copies-')));
  vi.stubEnv('HOME', join(root, 'home'));
  workspace = join(root, 'app', 'workspaces', 'feature-pan-1');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  saveProjectsConfig({ projects: { app: { name: 'App', path: join(root, 'app') } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
});

it('is ok when no workspace holds a copy', async () => {
  expect(await checkSettingsCopies()).toEqual({ name: 'Workspace settings copies', status: 'ok', message: 'No workspace holds a copy of your settings' });
});

it('warns with the paths and no content, and changes nothing', async () => {
  put('.claude/.caveman-variant', 'off', 1_700_000_000);
  const old = put('.overdeck/projects.yaml', 'marker: old\n', 1_700_000_000);
  const edited = put('.overdeck/config.yaml', 'marker: edited\n', 1_700_000_900);

  const row = await checkSettingsCopies();

  expect(row).toMatchObject({ status: 'warn', fix: 'Look at them, and delete them if you do not need them' });
  expect(row.message).toContain('Overdeck did not write these files, or somebody changed them. They may hold keys.');
  expect(row.message).toContain(edited);
  expect(row.message).not.toContain(old);
  expect(row.message).not.toContain('marker');
  expect(existsSync(old)).toBe(true);
  expect(readFileSync(edited, 'utf8')).toBe('marker: edited\n');
});
