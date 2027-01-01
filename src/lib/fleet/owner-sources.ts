/**
 * The one list of places from which an agent that starts here can get a key (PAN-8213). `LaunchRestriction` in
 * `owner-restrict.ts` works through it, and `owner-sources.test.ts` puts a key into each entry and starts an agent. So a new
 * place is an entry here, and its test fails until the test knows how to fill it.
 *
 * Tools are not in the list: the MCP servers of an agent come from one door (`mcp/agent-injection.ts`).
 */
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { isolationDir } from '../agent-isolation/paths.js';
import { GLOBAL_CONFIG_PATH } from '../config-yaml/defaults.js';
import { CLAUDE_OVERDECK_MCP_CONFIG_FILE } from '../mcp/overdeck-mcp-args.js';
import { getOverdeckHome } from '../paths.js';
import { listProjectsSync, PROJECTS_CONFIG_FILE } from '../projects.js';
import { canonicalPathAsync, expandHome } from '../projects/path-containment.js';
import { codexAgentHome } from '../runtimes/storage/codex.js';

/**
 * Where a variable comes from, and how a credential is known there. `name`: by its name or its value. `value`: only by its
 * value, because these are the keys of the model, and an agent cannot think without them.
 */
export const VARIABLE_SOURCES = {
  /** What the dashboard and the terminal have. A shell in front of the launcher drops it (`guardPane`). */
  terminal: 'name',
  /** `workspace.env.secrets_file` of the project, in the variables of the pane. */
  project: 'name',
  /** What Overdeck itself sets for the pane. */
  launch: 'name',
  /** The `.env` of the workspace, which the launcher exports with `workspace.env.load: true`, or the sandboxed Bash gets. */
  workspace: 'name',
  /** The exports of the model in the launcher, and those among the variables of the pane. */
  model: 'value',
  /** `env` in the settings of Claude Code, which it gives each command. Taken out for a sandboxed agent only. */
  settings: 'name',
} as const satisfies Record<string, 'name' | 'value'>;
export type VariableSource = keyof typeof VARIABLE_SOURCES;

export interface FileSource {
  /** Every file counts as a sign-in, whatever is in it. Otherwise only one with a credential in it does. */
  readonly signIn?: true;
  /** `start`: the folder in which the agent starts. Files that do not exist may be among them. */
  readonly paths: (start: string, vendors: readonly string[]) => Promise<readonly string[]>;
}

/** Sign-ins of command line tools that `HOME_SECRET_ENTRIES` leaves readable, under the home folder. */
const PROFILES: Readonly<Record<string, readonly string[]>> = {
  atlassian: ['.config/acli', '.config/.jira', '.jira.d'],
  github: ['.config/gh', '.git-credentials', '.config/git/credentials'],
  gitlab: ['.git-credentials', '.config/git/credentials'],
  google: ['.config/gws', '.config/gogcli'],
  linear: ['.config/linear', '.linear.toml'],
  notion: ['.config/notion'],
  slack: ['.slack', '.config/slack'],
  vercel: ['.vercel', '.config/vercel'],
};
/** The same under the Overdeck home that is not the user's (`user-access.ts`). */
const HOME_PROFILES: Readonly<Record<string, readonly string[]>> = { github: ['gh'], gitlab: ['glab'] };

const SHELL_PROFILES = ['.bashrc', '.bash_profile', '.profile', '.zshrc', '.zshenv', '.zprofile'];
const TOOL_SETTINGS = ['.claude.json', join('.claude', 'settings.json'), join('.claude', 'settings.local.json'), join('.codex', 'config.toml')];
/** What holds variables or servers in a folder with code. */
const HOLDS_VARIABLES = /^(\.env.*|\.dev\.vars.*|\.mcp\.json)$/;

const namesIn = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);
const inside = async (dir: string): Promise<string[]> => (await namesIn(dir)).map((name) => join(dir, name));

async function variableFilesOf(dir: string): Promise<string[]> {
  return [...(await namesIn(dir)).filter((name) => HOLDS_VARIABLES.test(name)).map((name) => join(dir, name)), join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json')];
}

/** A checkout or a workspace, its repositories, and the folders of its workers. */
async function foldersOf(root: string, repos: readonly string[]): Promise<string[]> {
  const swarm = await inside(join(root, '.swarm'));
  return [root, ...swarm].flatMap((dir) => [dir, ...repos.map((repo) => join(dir, repo))]);
}

/** The folder in which the agent starts and every one above it, up to the project, as `workspaceEnvForLaunch` looks for the `.env`. */
async function upToTheProject(start: string): Promise<string[]> {
  const roots = new Set(await Promise.all(listProjectsSync().map(({ config }) => canonicalPathAsync(config.path))));
  const dirs: string[] = [];
  for (let dir = await canonicalPathAsync(start); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (roots.has(dir)) return dirs;
    // In no project: only the folder itself, because there is no telling whose the ones above are.
    if (dirname(dir) === dir) return dirs.slice(0, 1);
  }
}

const flat = async (lists: readonly Promise<readonly string[]>[]): Promise<string[]> => (await Promise.all(lists)).flat();

export const FILE_SOURCES = {
  /** `projects.yaml` and the configuration of Overdeck, when somebody wrote a key into them. */
  configuration: { paths: async () => [PROJECTS_CONFIG_FILE, GLOBAL_CONFIG_PATH] },
  /** `workspace.env.secrets_file` of each project. */
  secrets: {
    paths: async () => listProjectsSync().flatMap(({ config }) => (config.workspace?.env?.secrets_file === undefined ? [] : [expandHome(config.workspace.env.secrets_file)])),
  },
  /** The folder in which the agent starts, and the workspace around it. */
  start: { paths: async (start) => flat((await upToTheProject(start)).map(variableFilesOf)) },
  /** The checkout of each project. */
  checkouts: {
    paths: async () => flat(listProjectsSync().map(async ({ config }) => flat((await foldersOf(expandHome(config.path), (config.workspace?.repos ?? []).map(({ path }) => path))).map(variableFilesOf)))),
  },
  /** Each workspace of each project, with its workers. */
  workspaces: {
    paths: async () => flat(listProjectsSync().map(async ({ config: { path, workspace } }) => {
      const roots = await inside(join(expandHome(path), workspace?.workspaces_dir || 'workspaces'));
      const dirs = await flat(roots.map((root) => foldersOf(root, (workspace?.repos ?? []).map(({ name }) => name))));
      return flat(dirs.map(variableFilesOf));
    })),
  },
  /** What an agent or a conversation was started with. One from before the rule has the key in it. */
  launches: {
    paths: async () => {
      const home = getOverdeckHome();
      const owners = await flat(['agents', 'conversations'].map((kind) => inside(join(home, kind))));
      const isolated = await flat(['agent', 'conversation'].map((kind) => inside(join(isolationDir(), kind))));
      return [
        ...owners.flatMap((dir) => [...[CLAUDE_OVERDECK_MCP_CONFIG_FILE, 'launcher.sh', 'pi-launcher.sh', 'ohmypi-launcher.sh'].map((name) => join(dir, name)), join(codexAgentHome(dir), 'config.toml')]),
        ...isolated.map((dir) => join(dir, 'bash-env.sh')),
      ];
    },
  },
  /** What the user wrote into the profile of a shell or into the settings of a tool. */
  user: { paths: async () => [...SHELL_PROFILES, ...TOOL_SETTINGS].map((name) => join(homedir(), name)) },
  /** The sign-ins of command line tools. */
  'sign-ins': {
    signIn: true,
    paths: async (_start, vendors) => vendors.flatMap((vendor) => [...(PROFILES[vendor] ?? []).map((entry) => join(homedir(), entry)), ...(HOME_PROFILES[vendor] ?? []).map((entry) => join(getOverdeckHome(), entry))]),
  },
} as const satisfies Record<string, FileSource>;
