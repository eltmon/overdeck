/** PAN-7850: the rows of `pan doctor` about this home. The Vitest worker's OVERDECK_HOME is an other home. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyUserAccess } from '../../../lib/env-loader.js';
import { OVERDECK_HOME } from '../../../lib/paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../lib/projects.js';
import { checkHome } from '../doctor-home.js';

const CONFIG = join(OVERDECK_HOME, 'config.yaml');
let user: string;

const row = (name: string, env: NodeJS.ProcessEnv = {}) => checkHome(env).find((check) => check.name === name)!;

beforeEach(() => {
  user = realpathSync(mkdtempSync(join(tmpdir(), 'doctor-home-')));
  mkdirSync(join(user, '.overdeck', 'logs'), { recursive: true });
  writeFileSync(join(user, '.overdeck.env'), 'LINEAR_API_KEY=value-in-the-file\n');
  vi.stubEnv('HOME', user);
  mkdirSync(OVERDECK_HOME, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(CONFIG, { force: true });
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(user, { recursive: true, force: true });
});

it('warns with the line to add until user_access is there', () => {
  expect(row('Access')).toMatchObject({ status: 'warn', fix: expect.stringContaining('user_access: [env-file]') });
  writeFileSync(CONFIG, 'user_access: []\n');
  expect(row('Access')).toMatchObject({ status: 'ok', message: expect.stringContaining('Not taken from the user: env-file'), fix: undefined });
});

it("is ok in the user's home, and finds its key there", () => {
  vi.stubEnv('OVERDECK_HOME', join(user, '.overdeck'));
  expect(checkHome({}).map(({ name, status, message }) => [name, status, message])).toEqual([
    ['Access', 'ok', 'reads ~/.overdeck.env'],
    ['Responsible projects', 'ok', 'This dashboard acts on all its projects'],
    ['LINEAR_API_KEY', 'ok', 'Set'],
  ]);
});

it('names the file of this home for LINEAR_API_KEY, not the one of the user', () => {
  expect(row('LINEAR_API_KEY')).toMatchObject({ status: 'warn', fix: `Add LINEAR_API_KEY to ${join(realpathSync(OVERDECK_HOME), '.overdeck.env')}` });
  expect(row('LINEAR_API_KEY', { LINEAR_API_KEY: 'x' }).status).toBe('ok');
});

it('names the projects that another home is responsible for', () => {
  writeFileSync(join(user, '.overdeck', 'logs', 'dashboard.log'), '');
  writeFileSync(join(user, '.overdeck', 'projects.yaml'), JSON.stringify({ projects: { real: { path: '/elsewhere', github_repo: 'acme/app' } } }));
  saveProjectsConfig({ projects: { app: { name: 'App', path: join(user, 'app'), github_repo: 'acme/app' } } });
  expect(row('Responsible projects')).toMatchObject({
    status: 'warn', message: expect.stringMatching(/only looks at app: the dashboard of ~\/\.overdeck is responsible for it/),
  });
});

it('shows no value of a token', () => {
  const env: NodeJS.ProcessEnv = { LINEAR_API_KEY: 'value-in-the-shell' };
  applyUserAccess(env);
  const said = JSON.stringify(checkHome(env));
  expect(said).toContain('shell (LINEAR_API_KEY)');
  expect(said).not.toContain('value-in-');
});
