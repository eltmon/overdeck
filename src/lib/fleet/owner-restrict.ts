/**
 * What an agent can do at a vendor whose write access has an owner (PAN-8213, `owner-assign.ts`).
 *
 * The owner never holds the key. It is a managed bot, and Overdeck makes each of its calls after the operator has decided
 * about that call (`clearWrite`, asked by `services/managed-bots/memory-abilities.ts`). To own an account allows nothing by itself.
 *
 * Everybody else gets nothing that can write there. `restrictOwner` says what a launch has to leave out:
 *
 * - MCP servers that stand for the vendor, by their address, their name or their key. One with a key that the operator
 *   registered as read-only stays, because the vendor itself refuses every write with it. A project without such a server
 *   gives its agents no access at all.
 * - The MCP servers of the user, for agents that work on their own (`--strict-mcp-config`).
 * - Variables with a credential of the vendor, by their name or by their value, from each of `VARIABLE_SOURCES`. `guardPane` has
 *   those of the pane, for `launchAgentPane`, which every launch and every relaunch goes through. What the launcher itself sets
 *   goes where it is read: `launchWorkspaceEnv` and `getProviderExportsForModel`.
 * - Files on this computer with such a credential, for a sandboxed agent, from each of `FILE_SOURCES`.
 *
 * `owner-sources.ts` is the one list of these places.
 *
 * A worker that no sandbox holds could read those files, so it does not start (`requireBoundary`). The agents of the
 * pipeline and the conversations of the operator are not stopped for that; docs/agent-fleets/owner.md says what stays open there.
 *
 * While nobody owns a vendor, `restrictOwner` answers null and nothing here changes a launch.
 */
import { access, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { getHarnessBehavior } from '@overdeck/contracts';

import { isAgentIsolationActive } from '../agent-isolation/config.js';
import { loadConfigNoMigration } from '../config-yaml/load.js';
import { BLANKED_PROVIDER_ENV } from '../child-env.js';
import { parseEnvFile } from '../env-loader.js';
import { listProjectsSync } from '../projects.js';
import { type ProjectMcpServer, resolveProjectMcpServers } from '../projects/project-mcp.js';
import type { RuntimeName } from '../runtimes/types.js';
import { listPackCatalog } from '../skill-overrides/catalog.js';
import { withAtlassianAuth } from '../skill-packs/atlassian.js';
import { readPackApiKeys, withPackApiKey } from '../skill-packs/pack-api-key.js';
import { workspaceEnvForLaunch } from '../workspace-env.js';
import { accountOfServer, accountsWithPartOf, grantsCountFrom, listOwnerships, OwnerError, type WriteGrant, writeGrantFor } from './owner-assign.js';
import { FILE_SOURCES, type FileSource, VARIABLE_SOURCES, type VariableSource } from './owner-sources.js';
import { CREDENTIAL_WORDS, credentialsOfServer, isVendorGateway, vendorLabel, vendorsNamedIn, vendorsOfServer, vendorWords } from './owner-vendors.js';

/** An agent cannot be kept from a credential, or a brief holds one. The text names no value. */
export class VendorBoundaryError extends Error {
  override readonly name = 'VendorBoundaryError';
  constructor(readonly code: 'vendor-boundary' | 'holds-a-credential', message: string) {
    super(message);
  }
}

export interface NamedServer {
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** What it can stand for, when that is more than its name and address say (an app of a managed bot, PAN-8197). */
  readonly vendors?: readonly string[];
  /** Overdeck itself keeps it to `vendors`. Without this they are a guess from its words, and a gateway among them can reach everybody. */
  readonly isKeptToVendors?: boolean;
}

type Access = { readonly kind: 'open' | 'read' } | { readonly kind: 'write'; readonly accounts: ReadonlyArray<{ readonly vendor: string; readonly account: string }> };

/**
 * What a server can do at the vendors that have an owner. A key that nobody registered counts as a key that can write, at
 * every account the vendor has here, because Overdeck cannot know whose it is.
 */
function accessOf(server: NamedServer, nowMs: number): Access {
  const known = accountOfServer(server, nowMs);
  if (known) return known.access === 'read' ? { kind: 'read' } : { kind: 'write', accounts: [known] };
  const vendors = server.vendors ?? vendorsOfServer(server);
  const isGateway = server.isKeptToVendors !== true && vendors.some(isVendorGateway);
  const named = listOwnerships(nowMs).filter(({ vendor }) => isGateway || vendors.includes(vendor));
  const accounts = named.length > 0 ? named : accountsWithPartOf(server, nowMs);
  return accounts.length === 0 ? { kind: 'open' } : { kind: 'write', accounts };
}

export type WriteClearance =
  /** Empty when the call cannot write at a vendor that has an owner. Otherwise each call needs the operator. */
  | { readonly grants: readonly WriteGrant[] }
  | { readonly refused: 'vendor-owned' | 'owner-changed' | 'owner-draining'; readonly message: string };

/**
 * Whether `agentId` may call this server now. `saidAtMs`: when the operator allowed the tool, and when the agent asked for
 * the call. What is older than the last change of the owner does not count.
 */
export function clearWrite(agentId: string, server: NamedServer, saidAtMs: readonly number[], nowMs: number): WriteClearance {
  const access = accessOf(server, nowMs);
  if (access.kind !== 'write') return { grants: [] };
  try {
    const grants = access.accounts.map((account) => writeGrantFor(agentId, account, nowMs));
    const from = Math.max(...access.accounts.map((account) => grantsCountFrom(account, nowMs)));
    if (from > 0 && saidAtMs.some((at) => at <= from)) return { refused: 'owner-changed', message: 'The agent that writes there was changed since this was allowed. Take this tool away and allow it again.' };
    return { grants };
  } catch (error) {
    if (!(error instanceof OwnerError)) throw error;
    return { refused: error.code === 'draining' ? 'owner-draining' : 'vendor-owned', message: error.message };
  }
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A shorter value is in too many texts by chance. */
const VALUE_MIN = 8;

/** So many files are read at once: there can be thousands of agents, and the dashboard goes on working meanwhile. */
const READ_AT_ONCE = 32;

/** The variables that a file sets: lines as in a `.env` or a script, or `env` in the settings of Claude Code. */
function variablesIn(text: string): Record<string, string> {
  if (!text.trimStart().startsWith('{')) return parseEnvFile(text.replace(/^\s*export\s+/gm, ''));
  try {
    const env: unknown = (JSON.parse(text) as { env?: unknown }).env;
    return Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

/** `case` patterns for the name of a variable between two underscores. A short word, such as `gh`, has to stand alone. */
const wordPattern = (word: string): string => (word.length < 4 ? `*_${word}_*` : `*${word}*`);
const CREDENTIAL_PATTERN = `${CREDENTIAL_WORDS.map((word) => `*${word}*`).join('|')}|*_PAT_*`;

const matches = (pattern: string, name: string): boolean => new RegExp(`^${pattern.replaceAll('*', '.*')}$`).test(name);

export interface PaneStart {
  readonly project: Readonly<Record<string, string>>;
  readonly own: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
}

export class LaunchRestriction {
  constructor(
    readonly vendors: readonly string[],
    /** Every credential that can write there, as far as a project or a pack connects it. */
    private readonly values: readonly string[],
    private readonly connected: readonly NamedServer[],
    private readonly nowMs: number,
  ) {}

  /** Whether an agent that is not the owner may have this server. */
  allows(name: string, server: ProjectMcpServer): boolean {
    if (server.type === 'http') return accessOf({ name, url: server.url, headers: server.headers }, this.nowMs).kind !== 'write' && !this.holds(JSON.stringify(server));
    // Overdeck cannot see what a program does with its key, so there is no read-only one.
    const words = [name, server.command, ...server.args, ...Object.keys(server.env)];
    return !words.some((word) => vendorsNamedIn(word).some((vendor) => this.vendors.includes(vendor))) && !this.holds(JSON.stringify(server));
  }

  /** Whether the text has one of the credentials in it. */
  holds(text: string): boolean {
    return this.values.some((value) => text.includes(value));
  }

  private isCredential(name: string, value: string): boolean {
    if (name.startsWith('OVERDECK_')) return false;
    const padded = `_${name.toUpperCase()}_`;
    const named = this.vendors.flatMap(vendorWords).some((word) => matches(wordPattern(word), padded)) && CREDENTIAL_PATTERN.split('|').some((pattern) => matches(pattern, padded));
    return named || this.holds(value);
  }

  /** The variables of one source (`owner-sources.ts`) without the credentials. */
  clean(source: VariableSource, env: Readonly<Record<string, string>>): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter(([name, value]) => !(VARIABLE_SOURCES[source] === 'value' ? this.holds(value) : this.isCredential(name, value))));
  }

  /**
   * Commands for a shell. They look at the variables when it runs, because a terminal has others than the dashboard.
   * `known` adds names whose value gives them away, and `keep` has the names that were looked at already.
   */
  shellCommands(known: Readonly<Record<string, string | undefined>> = process.env, keep: readonly string[] = []): string[] {
    const words = [...new Set(this.vendors.flatMap(vendorWords))].map(wordPattern).join('|');
    const byValue = Object.entries(known).filter(([name, value]) => value !== undefined && VARIABLE.test(name) && !name.startsWith('OVERDECK_') && !keep.includes(name) && this.holds(value)).map(([name]) => name);
    return [
      'shopt -s nocasematch',
      `while IFS= read -r _od_name; do case "$_od_name" in ${['OVERDECK_*', ...keep.filter((name) => VARIABLE.test(name))].join('|')}) ;; *) case "_\${_od_name}_" in ${words}) case "_\${_od_name}_" in ${CREDENTIAL_PATTERN}) unset "$_od_name" ;; esac ;; esac ;; esac; done < <(compgen -e)`,
      'shopt -u nocasematch; unset _od_name',
      ...byValue.map((name) => `unset ${name}`),
    ];
  }

  /**
   * What a pane starts with. `project` has the secrets of the project, and `own` what Overdeck itself sets. The variable of a
   * model key goes only when its value is a credential of an owned vendor, because the agent cannot think without it. The
   * program runs in a shell that first drops what its terminal inherited.
   */
  guardPane({ project, own, argv }: PaneStart): { env: Record<string, string>; argv: string[] } {
    const env = { ...this.clean('project', project), ...Object.fromEntries(Object.entries(own).flatMap(([name, value]) => Object.entries(this.clean(Object.hasOwn(BLANKED_PROVIDER_ENV, name) ? 'model' : 'launch', { [name]: value })))) };
    const commands = this.shellCommands({ ...process.env, ...project, ...own }, Object.keys(env));
    return { env, argv: ['bash', '-c', [...commands, 'exec "$@"'].join('; '), 'overdeck-launch', ...argv] };
  }

  /** Whether a tool of this name, as Claude Code writes it, belongs to a server that can write there. */
  coversTool(toolName: string): boolean {
    const name = /^mcp__(.+?)__/.exec(toolName)?.[1];
    if (name === undefined) return false;
    const servers = this.connected.filter((server) => server.name === name);
    if (servers.length > 0) return servers.some((server) => accessOf(server, this.nowMs).kind === 'write' || this.holds(JSON.stringify(server)));
    return vendorsNamedIn(name).some((vendor) => this.vendors.includes(vendor));
  }

  /** The files of this computer that hold a sign-in or a credential for there, for an agent that starts in `start`. */
  async files(start: string): Promise<string[]> {
    const sources: FileSource[] = Object.values(FILE_SOURCES);
    const paths = (signIn: boolean): Promise<string[]> =>
      Promise.all(sources.filter((source) => (source.signIn === true) === signIn).map((source) => source.paths(start, this.vendors))).then((lists) => [...new Set(lists.flat())]);
    const holding: string[] = [];
    const candidates = await paths(false);
    for (let at = 0; at < candidates.length; at += READ_AT_ONCE) {
      const batch = await Promise.all(candidates.slice(at, at + READ_AT_ONCE).map(async (path) => {
        const text = await readFile(path, 'utf8').catch(() => null);
        return text !== null && (this.holds(text) || Object.entries(variablesIn(text)).some(([name, value]) => this.isCredential(name, value))) ? [path] : [];
      }));
      holding.push(...batch.flat());
    }
    for (const path of await paths(true)) if (await access(path).then(() => true, () => false)) holding.push(path);
    // A link is denied together with the file that it leads to.
    return [...new Set((await Promise.all(holding.map(async (path) => [path, await realpath(path).catch(() => path)]))).flat())];
  }

  /** What takes these variables of the user's settings of Claude Code out of a sandboxed Bash, as an empty value. */
  async blankedSettings(): Promise<Record<string, string>> {
    const env = variablesIn(await readFile(join(homedir(), '.claude', 'settings.json'), 'utf8').catch(() => ''));
    const stays = this.clean('settings', env);
    return Object.fromEntries(Object.keys(env).filter((name) => VARIABLE.test(name) && !Object.hasOwn(stays, name)).map((name) => [name, '']));
  }
}

/**
 * Every server with an address that an agent here could get, of each project and of each skill pack, with its key. Packs count
 * whether or not they are on, because that can differ for each issue. `connectedServers` asks for one project what is on there;
 * it cannot be used here, because it needs the launch of the packs, which needs this module.
 */
async function everyServer(): Promise<NamedServer[]> {
  const warn = (): void => {};
  const [projects, packs, keys, config] = await Promise.all([
    Promise.all(listProjectsSync().map(({ config: { path } }) => resolveProjectMcpServers({ cwd: path, reservedNames: [], warn }))),
    listPackCatalog({}),
    readPackApiKeys(),
    loadConfigNoMigration(),
  ]);
  return [
    ...projects.map(({ servers }) => servers),
    ...packs.map(({ id, manifest }) => withAtlassianAuth(withPackApiKey(id, { ...manifest?.mcpServers }, keys).servers, config.config.trackerKeys)),
  ].flatMap((servers) => Object.entries<ProjectMcpServer>(servers)).flatMap(([name, server]) => (server.type === 'http' ? [{ name, url: server.url, headers: server.headers }] : []));
}

/** What agents other than the owners have to go without now. Null while no vendor has an owner. */
export async function restrictOwner(nowMs: number = Date.now()): Promise<LaunchRestriction | null> {
  const vendors = [...new Set(listOwnerships(nowMs).map(({ vendor }) => vendor))];
  if (vendors.length === 0) return null;
  const connected = await everyServer();
  const keysOf = (kind: Access['kind']): string[] => connected.filter((server) => accessOf(server, nowMs).kind === kind).flatMap(credentialsOfServer);
  // What a server sends beside a key that only reads, such as the key of a proxy, cannot write alone.
  const harmless = new Set(keysOf('read'));
  return new LaunchRestriction(vendors, [...new Set(keysOf('write'))].filter((value) => !harmless.has(value)).filter((value) => value.length >= VALUE_MIN), connected, nowMs);
}

/** What a pane starts with: everything while no vendor has an owner. Throws when nobody can say what has to go, so that the pane does not start. */
export async function guardPane(start: PaneStart): Promise<{ env: Record<string, string>; argv: readonly string[] }> {
  return (await restrictOwner())?.guardPane(start) ?? { env: { ...start.project, ...start.own }, argv: start.argv };
}

/** The `.env` of the workspace that a launcher exports, or that a sandboxed Bash gets. This is where a launch reads it. */
export async function launchWorkspaceEnv(workingDir: string): Promise<Record<string, string>> {
  const env = workspaceEnvForLaunch(workingDir);
  return Object.keys(env).length === 0 ? env : (await restrictOwner())?.clean('workspace', env) ?? env;
}

/** Refuses a worker that could read the files of this computer while a vendor has an owner. `harness` left out: it is not chosen yet. */
export function requireBoundary(harness: RuntimeName | undefined, isolated: boolean = isAgentIsolationActive('worker'), nowMs: number = Date.now()): void {
  const [owned] = listOwnerships(nowMs);
  if (!owned) return;
  const behavior = harness === undefined ? null : getHarnessBehavior(harness);
  if (isolated && (behavior === null || (behavior.launchCommandKind === 'claude-code' && behavior.capabilities.agentIsolation === 'os-sandbox'))) return;
  const why = `One agent alone writes at ${vendorLabel(owned.vendor)}, and this worker could read its key on this computer, so it was not started.`;
  throw new VendorBoundaryError('vendor-boundary', isolated
    ? `${why} Use Claude Code for it: ${harness} has no sandbox that Overdeck can set up.`
    : `${why} The operator can turn on agent isolation (Settings → Agent isolation), or end the rule on the Agents page.`);
}

/** Refuses a brief with a credential in it. It would go into a prompt, to another computer or to an external agent. */
export async function requireNoCredential(brief: string): Promise<void> {
  if ((await restrictOwner())?.holds(brief)) throw new VendorBoundaryError('holds-a-credential', 'This brief holds a key for a vendor that has one writer, so nothing was started or sent. Leave the key out.');
}

/** Why nobody can allow this tool call in a session: its server can write at a vendor, and only the broker asks the operator for the owner. */
export async function ownedToolRefusal(toolName: string | null | undefined): Promise<{ error: string; code: 'vendor-owned' } | null> {
  if (!toolName?.startsWith('mcp__') || !(await restrictOwner())?.coversTool(toolName)) return null;
  return { error: 'One agent alone writes at this vendor, and this is another one. Deny the call, and give the work to the owner.', code: 'vendor-owned' };
}
