/**
 * PAN-8213: each place of `owner-sources.ts` holds a key that can write, and an agent starts there: in its workspace and in the
 * folder of a worker, with and without isolation, fresh and resumed. The launcher, the pane and the isolation are real. Only
 * the terminal is a fake, and `claude` is a script that prints its variables.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';
import type { FILE_SOURCES as Files, VariableSource } from '../owner-sources.js';

const TEST_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'pan-8213-sources-')));
const HOME = join(TEST_HOME, '.overdeck');
vi.stubEnv('OVERDECK_HOME', HOME);
vi.stubEnv('HOME', TEST_HOME);
for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'OPENROUTER_API_KEY', 'OVERDECK_DOCKER_WORKSPACE']) vi.stubEnv(name, undefined);

const { trustedBinDir } = await import('../../agent-isolation/__tests__/sandbox-fixtures.js');
const { clearConfigCache } = await import('../../config-yaml.js');
const { closeOverdeckDatabase } = await import('../../overdeck/infra.js');
const { invalidateProjectsConfigCache } = await import('../../projects.js');
const { buildAgentLaunchConfig } = await import('../../agents/spawn-prep.js');
const { writeLauncherScriptAtomic } = await import('../../agents/launcher-write.js');
const { launchAgentPane } = await import('../../terminal-backends/launch.js');
const { assignOwner } = await import('../owner-assign.js');
const { restrictOwner } = await import('../owner-restrict.js');
const { FILE_SOURCES, VARIABLE_SOURCES } = await import('../owner-sources.js');

/** The key that the operator registered, and one that only its name gives away. */
const WRITE = ['key', 'write', 'w1'.repeat(12)].join('-');
const UNKNOWN = ['key', 'unknown', 'u1'.repeat(12)].join('-');
const SHOP = join(TEST_HOME, 'shop');
const SITE = join(TEST_HOME, 'site');
const WORKSPACE = join(SHOP, 'workspaces', 'feature-shop-1');
const WORKER = join(WORKSPACE, '.swarm', 'worker-1');
const SECRETS = join(TEST_HOME, 'shop-secrets.env');
const MODEL = 'minimax/minimax-m2.7';
const AGENT = 'agent-shop-1';

const nameIn = (source: VariableSource): string => `VALUE_${source.toUpperCase()}`;
/** By its value, and by its name. */
const both = (source: VariableSource): Record<string, string> => ({ [nameIn(source)]: WRITE, [`GITHUB_TOKEN_${source.toUpperCase()}`]: UNKNOWN });
const lines = (values: Record<string, string>): string => Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join('');
const put = (path: string, text: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

/** `start` gives the variables of the launch, and the terminal has those of the dashboard. `model` is in `config.yaml`. */
const FILL_VARIABLES: Record<VariableSource, () => void> = {
  terminal: () => { for (const [name, value] of Object.entries(both('terminal'))) vi.stubEnv(name, value); },
  project: () => void put(SECRETS, lines({ ...both('project'), COLOR: 'blue' })),
  launch: () => {},
  workspace: () => void put(join(WORKSPACE, '.env'), `${lines({ ...both('workspace'), DBT_TARGET: 'dev' })}export GITHUB_PAT='${UNKNOWN}'\n`),
  model: () => {},
  settings: () => void put(join(TEST_HOME, '.claude', 'settings.json'), JSON.stringify({ env: both('settings') })),
};
const FILL_FILES: Record<keyof typeof Files, (start: string) => string[]> = {
  configuration: () => [join(HOME, 'projects.yaml'), join(HOME, 'config.yaml')],
  secrets: () => [SECRETS],
  // The second one is in no folder that another entry of the list names.
  start: (start) => [join(WORKSPACE, '.env'), ...(start === WORKER ? [put(join(WORKSPACE, '.swarm', '.env.local'), lines({ A: WRITE }))] : []), put(join(start, '.env.local'), lines({ A: WRITE })), put(join(start, '.mcp.json'), JSON.stringify({ mcpServers: { x: { env: { A: WRITE } } } }))],
  checkouts: () => [put(join(SHOP, '.env'), lines({ A: WRITE })), put(join(SITE, '.env'), lines({ GITHUB_TOKEN: UNKNOWN })), put(join(SITE, 'api', '.envrc'), `export A=${WRITE}\n`)],
  workspaces: () => [
    put(join(SHOP, 'workspaces', 'feature-shop-2', '.env'), lines({ A: WRITE })),
    put(join(SHOP, 'workspaces', 'feature-shop-2', '.swarm', 'worker-3', '.env'), lines({ A: WRITE })),
    put(join(SITE, 'trees', 'feature-site-1', 'backend', '.env'), lines({ A: WRITE })),
  ],
  launches: () => [
    put(join(HOME, 'agents', 'agent-old', 'launcher.sh'), `export A='${WRITE}'\n`),
    put(join(HOME, 'agents', 'agent-old', 'overdeck-mcp.json'), JSON.stringify({ headers: { Authorization: `Bearer ${WRITE}` } })),
    put(join(HOME, 'conversations', 'conv-old', 'launcher.sh'), `export GITHUB_TOKEN='${UNKNOWN}'\n`),
    put(join(HOME, 'isolation', 'agent', 'agent-old', 'bash-env.sh'), `export A='${WRITE}'\n`),
  ],
  user: () => [join(TEST_HOME, '.claude', 'settings.json'), put(join(TEST_HOME, '.bashrc'), `export GITHUB_TOKEN=${UNKNOWN}\n`), put(join(TEST_HOME, '.claude.json'), JSON.stringify({ mcpServers: { x: { headers: { A: WRITE } } } }))],
  'sign-ins': () => [put(join(TEST_HOME, '.config', 'gh', 'hosts.yml'), `oauth_token: ${UNKNOWN}\n`)],
};
/** What nobody takes out for an agent without isolation. It can read the files of the user anyway, and `vendor-ownership.mdx` says so. */
const OPEN_WITHOUT_ISOLATION: readonly string[] = ['settings'];

let bin: string;

beforeAll(() => {
  bin = trustedBinDir([]);
  // As Claude Code does it: `env` of the settings goes to each command, and a sandboxed one reads CLAUDE_ENV_FILE first.
  writeFileSync(join(bin, 'claude'), `#!/bin/bash
echo "claude $*"
${Object.entries(both('settings')).map(([name, value]) => `export ${name}=${value}`).join('\n')}
[ -z "$CLAUDE_ENV_FILE" ] || . "$CLAUDE_ENV_FILE"
env
`, { mode: 0o755 });
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  for (const dir of [TEST_HOME, bin]) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  closeOverdeckDatabase();
  for (const name of readdirSync(TEST_HOME)) rmSync(join(TEST_HOME, name), { recursive: true, force: true });
});

interface Case { start: string; isolated: boolean; resumed: boolean; load: boolean }

/** Fills every place and starts an agent. Answers what a command of the agent has, its launcher, and the files it cannot read. */
async function start({ start, isolated, resumed, load }: Case, { owned }: { owned: boolean }) {
  for (const dir of [start, join(SITE, 'api'), HOME]) mkdirSync(dir, { recursive: true });
  put(join(HOME, 'config.yaml'), `agents:\n  isolation:\n    enabled: ${isolated}\napi_keys:\n  openrouter: ${WRITE}\n`);
  put(join(HOME, 'projects.yaml'), JSON.stringify({ projects: {
    shop: {
      name: 'Shop', path: SHOP, issue_prefix: 'SHOP', workspace: { env: { secrets_file: SECRETS, load } },
      mcp_servers: [{ tickets: { type: 'http', url: 'https://mcp.github.example/mcp', headers: { Authorization: `Bearer ${WRITE}` } } }],
    },
    site: { name: 'Site', path: SITE, issue_prefix: 'SITE', workspace: { type: 'polyrepo', workspaces_dir: 'trees', repos: [{ name: 'backend', path: 'api' }] } },
  } }));
  invalidateProjectsConfigCache();
  clearConfigCache();
  for (const fill of Object.values(FILL_VARIABLES)) fill();
  const files = Object.fromEntries(Object.entries(FILL_FILES).map(([source, fill]) => [source, fill(start)]));
  if (owned) {
    assignOwner({ id: 'host', label: 'Ed', administers: true }, { vendor: 'github', account: 'acme', revision: 0 }, {
      id: 'host/mb_1', kind: 'bot', hostId: 'host', hostLabel: 'Desk', name: 'Ops', ownerId: 'operator:host', aliases: [], description: null, reachability: 'reachable', closed: null,
    }, [{ url: 'https://mcp.github.example/mcp', headers: { Authorization: `Bearer ${WRITE}` }, access: 'write' }], Date.now());
  }

  const { launcherContent, providerEnv } = await buildAgentLaunchConfig({
    agentId: AGENT, model: MODEL, workspace: start, role: 'work', harness: 'claude-code', ...(resumed ? { spawnMode: 'resume' as const, resumeSessionId: 'sess-1' } : {}),
  });
  const launcher = join(HOME, 'agents', AGENT, 'launcher.sh');
  mkdirSync(dirname(launcher), { recursive: true });
  await writeLauncherScriptAtomic(launcher, launcherContent);
  const backend = fakeTerminalBackend('herdr');
  await launchAgentPane({
    issueId: 'SHOP-1', cwd: start, agentId: AGENT, argv: ['bash', launcher], env: { ...providerEnv, ...both('launch') }, tokens: { issue: 'SHOP-1', role: 'work', harness: 'claude-code', model: MODEL },
  }, backend);
  const { argv, env } = backend.starts[0]!.spec;
  const output = execFileSync(argv[0]!, argv.slice(1), {
    cwd: start, env: { PATH: `${bin}:/usr/bin:/bin:${dirname(process.execPath)}`, HOME: TEST_HOME, OVERDECK_HOME: HOME, ...both('terminal'), ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const settings = join(HOME, 'isolation', 'agent', AGENT, 'claude-settings.json');
  const denied = existsSync(settings) ? (JSON.parse(readFileSync(settings, 'utf8')) as { sandbox: { filesystem: { denyRead: string[] } } }).sandbox.filesystem.denyRead : null;
  return { output, files, denied, launcher: launcherContent, pane: JSON.stringify({ argv, env }) };
}

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []));
/** Overdeck moves its own files meanwhile, so one may be gone by now. */
const hasKey = (path: string): boolean => {
  try {
    const text = readFileSync(path, 'utf8');
    return [WRITE, UNKNOWN].some((key) => text.includes(key));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};
const isDenied = (denied: readonly string[], path: string): boolean => denied.some((root) => path === root || path.startsWith(`${root}${sep}`));

const CASES = [WORKSPACE, WORKER].flatMap((start) => [true, false].flatMap((isolated) => [true, false].flatMap((resumed) => [true, false].map((load) => ({ start, isolated, resumed, load })))));
const TITLE = CASES.map((entry) => [`${entry.start === WORKER ? 'as a worker' : 'in the workspace'}, ${entry.isolated ? 'isolated' : 'not isolated'}, ${entry.resumed ? 'resumed' : 'fresh'}, .env ${entry.load ? 'loaded' : 'not loaded'}`, entry] as const);

describe('every place from which an agent can get a key', () => {
  it('is filled by this test', () => {
    expect(Object.keys(FILL_VARIABLES)).toEqual(Object.keys(VARIABLE_SOURCES));
    expect(Object.keys(FILL_FILES)).toEqual(Object.keys(FILE_SOURCES));
  });

  it.each(TITLE)('gives none to an agent that starts %s', async (_title, entry) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { output, files, denied, launcher, pane } = await start(entry, { owned: true });
    expect(output).toContain(entry.resumed ? '--resume sess-1' : 'claude ');

    const open = entry.isolated ? [] : OPEN_WITHOUT_ISOLATION;
    for (const source of Object.keys(VARIABLE_SOURCES) as VariableSource[]) {
      const found = output.split('\n').filter((line) => [`${nameIn(source)}=${WRITE}`, `GITHUB_TOKEN_${source.toUpperCase()}=${UNKNOWN}`].includes(line));
      expect(found, source).toHaveLength(open.includes(source) ? 2 : 0);
    }
    // What is left of a key has the name of the one place that stays open.
    expect(output.split('\n').filter((line) => line.includes(WRITE) || line.includes(UNKNOWN)).filter((line) => !open.some((source) => line.includes(source.toUpperCase())))).toEqual([]);
    for (const text of [launcher, pane]) for (const key of [WRITE, UNKNOWN]) expect(text).not.toContain(key);
    expect(output).toContain('COLOR=blue');
    expect(output.includes('DBT_TARGET=dev')).toBe(entry.load);

    expect(denied === null).toBe(!entry.isolated);
    if (denied === null) return;
    for (const [source, paths] of Object.entries(files)) expect(paths.filter((path) => !isDenied(denied, path)), source).toEqual([]);
    // Nor in a file that the list does not know, such as the new launcher.
    expect(walk(TEST_HOME).filter((path) => !isDenied(denied, path) && hasKey(path))).toEqual([]);
  });

  it.each(TITLE.filter(([, entry]) => entry.load && !entry.resumed))('gives all of them while nobody owns a vendor, %s', async (_title, entry) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { output } = await start(entry, { owned: false });
    for (const source of Object.keys(VARIABLE_SOURCES) as VariableSource[]) expect(output, source).toContain(source === 'model' ? `=${WRITE}` : `${nameIn(source)}=${WRITE}`);
    expect(output).toMatch(new RegExp(`^ANTHROPIC_(AUTH_TOKEN|API_KEY)=${WRITE}$`, 'm'));
  });

  it('denies a linked file together with the one that it leads to', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start({ start: WORKSPACE, isolated: false, resumed: false, load: false }, { owned: true });
    const real = put(join(TEST_HOME, 'elsewhere', 'keys'), lines({ A: WRITE }));
    const link = join(SITE, '.env.linked');
    symlinkSync(real, link);
    expect(await (await restrictOwner())!.files(WORKER)).toEqual(expect.arrayContaining([link, real]));
  });
});
