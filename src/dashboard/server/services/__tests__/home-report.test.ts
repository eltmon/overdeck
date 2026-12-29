/**
 * PAN-7850: what a dashboard says about its home at start. OVERDECK_HOME is the folder of this Vitest worker, so
 * this process runs in an other home; HOME is a temp folder with the home of the user in it.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActivityEventStoreProvider } from '../../../../lib/activity-logger.js';
import { applyUserAccess } from '../../../../lib/env-loader.js';
import { OVERDECK_HOME } from '../../../../lib/paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../../lib/projects.js';
import { reportThisHome } from '../home-report.js';

const SECRETS = ['value-in-the-file', 'value-in-the-shell'];
const CONFIG = join(OVERDECK_HOME, 'config.yaml');

let user: string;
let lines: string[];
let notices: Array<{ message: string; details: string; level: string; audience: string }>;

beforeEach(() => {
  user = realpathSync(mkdtempSync(join(tmpdir(), 'home-report-')));
  mkdirSync(join(user, '.overdeck', 'logs'), { recursive: true });
  mkdirSync(join(user, '.config', 'gh'), { recursive: true });
  writeFileSync(join(user, '.config', 'gh', 'hosts.yml'), '');
  writeFileSync(join(user, '.overdeck.env'), `GITHUB_TOKEN=${SECRETS[0]}\n`);
  vi.stubEnv('HOME', user);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  mkdirSync(OVERDECK_HOME, { recursive: true });

  lines = [];
  notices = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  const seen = new Set<string>();
  setActivityEventStoreProvider(() => ({
    append: () => 1,
    appendAsync: async () => 1,
    appendOnce: async (event: { payload: (typeof notices)[number] }, key: string) => {
      if (seen.has(key)) return 'duplicate';
      seen.add(key);
      notices.push(event.payload);
      return 'appended';
    },
  }) as never);
});

afterEach(() => {
  setActivityEventStoreProvider(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(CONFIG, { force: true });
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(user, { recursive: true, force: true });
});

const access = () => lines.filter((line) => line.startsWith('[overdeck] Access: '));

describe('a home that never answered user_access', () => {
  it('names the file it reads, what it does not take and where to change that, and gives one notice', async () => {
    vi.stubEnv('OVERDECK_SHELL_LEFT_OUT', 'LINEAR_API_KEY');
    await reportThisHome();
    expect(access()).toEqual([expect.stringMatching(/this home reads .*\/\.overdeck\.env \(not there\)\. Not taken from the user: env-file \(~\/\.overdeck\.env\), shell \(LINEAR_API_KEY\), gh \(your sign-in of gh\)\. To take one, add it to user_access in .*\/config\.yaml\.$/)]);
    expect(notices).toEqual([expect.objectContaining({
      message: 'This Overdeck home no longer uses your ~/.overdeck.env.', level: 'warn', audience: 'feed',
      details: expect.stringContaining('user_access: [env-file, shell, gh]'),
    })]);

    await reportThisHome();
    expect(notices).toHaveLength(1);
    expect(readdirSync(join(user, '.overdeck', 'homes'))).toHaveLength(1);
  });

  it('shows no value of a token, from the file or from the shell', async () => {
    const env: NodeJS.ProcessEnv = { LINEAR_API_KEY: SECRETS[1] };
    applyUserAccess(env);
    vi.stubEnv('OVERDECK_SHELL_LEFT_OUT', env.OVERDECK_SHELL_LEFT_OUT);
    await reportThisHome();
    const said = JSON.stringify([lines, notices]);
    expect(said).toContain('LINEAR_API_KEY');
    for (const secret of SECRETS) expect(said).not.toContain(secret);
  });

  it('gives no notice when the user has nothing to leave out', async () => {
    rmSync(join(user, '.overdeck.env'));
    rmSync(join(user, '.config'), { recursive: true });
    await reportThisHome();
    expect(access()).toEqual([expect.stringMatching(/\(not there\)\.$/)]);
    expect(notices).toEqual([]);
  });
});

it('says the same and gives no notice when user_access is []', async () => {
  await reportThisHome();
  const [before] = access();
  notices.length = 0;
  setActivityEventStoreProvider(() => { throw new Error('nothing is emitted'); });
  writeFileSync(CONFIG, 'user_access: []\n');
  await reportThisHome();
  expect(access()).toEqual([before, before]);
});

it('names what it takes, and leaves that out of the rest', async () => {
  writeFileSync(CONFIG, 'user_access: [gh, github]\n');
  await reportThisHome();
  expect(access()[0]).toContain('Taken from the user: gh. Not taken from the user: env-file (~/.overdeck.env). ');
  expect(access()[0]).toContain('user_access has 1 name(s) that Overdeck does not know.');
});

it('names a project of another home and the home that is responsible', async () => {
  writeFileSync(join(user, '.overdeck', 'logs', 'dashboard.log'), '');
  writeFileSync(join(user, '.overdeck', 'projects.yaml'), JSON.stringify({ projects: { real: { path: '/elsewhere', github_repo: 'acme/app' } } }));
  saveProjectsConfig({ projects: {
    app: { name: 'App', path: join(user, 'app'), github_repo: 'acme/app' },
    mine: { name: 'Mine', path: join(user, 'mine') },
  } });
  await reportThisHome();
  expect(lines.filter((line) => line.includes('only looks at'))).toEqual([
    expect.stringMatching(/^\[overdeck\] .* only looks at app: the dashboard of ~\/\.overdeck is responsible for it\./),
  ]);
});

it("says one line in the user's home, and registers nothing", async () => {
  vi.stubEnv('OVERDECK_HOME', join(user, '.overdeck'));
  await reportThisHome();
  expect(lines).toEqual(['[overdeck] Access: reads ~/.overdeck.env']);
  expect(notices).toEqual([]);
  expect(existsSync(join(user, '.overdeck', 'homes'))).toBe(false);
});
