/**
 * Agent isolation doctor checks (PAN-5754 WI-24, FR-13).
 *
 * Reports the `agents.isolation` switch, Claude Code's sandbox prerequisites on Linux (an
 * isolated Claude Code launch is refused without them, D-12), whether the dashboard peer rule
 * can run (it needs /proc), Docker access, and one row per configured harness that cannot
 * fully isolate an agent (D-14).
 */
import { getHarnessBehavior, type HarnessAgentIsolation } from '@overdeck/contracts';

import type { AgentIsolationDeps } from '../../lib/agent-isolation/launch.js';
import { COMMONDIR_FIX, commondirProblem, mainGitDirOf } from '../../lib/agent-isolation/commondir-check.js';
import { findClaudeSandboxBinaries, ISOLATION_ESCAPE_HATCH, SANDBOX_PREREQUISITE_FIX } from '../../lib/agent-isolation/prerequisites.js';
import { defaultPushCredentialPaths, judgePushCredential, readPushCredential, type PushCredentialPaths } from '../../lib/agent-isolation/push-credential.js';
import { readAgentIsolationConfig } from '../../lib/agent-isolation/config.js';
import { sharedWritableRoots } from '../../lib/agent-isolation/policy.js';
import { getOverdeckHome } from '../../lib/paths.js';
import { loadGlobalConfig } from '../../lib/config-yaml/load.js';
import type { YamlConfig } from '../../lib/config-yaml/schema.js';
import type { RuntimeName } from '../../lib/runtimes/types.js';

// CheckResult re-declared locally (doctor.ts import would create a cycle — see doctor-hooks-drift.ts).
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface ProjectPushCredential {
  project: string;
  remoteUrl: string;
  helpers: string[];
}

export interface AgentIsolationDoctorDeps extends AgentIsolationDeps {
  /** The harnesses the configuration can launch; defaults to claude-code plus every configured `harness`. */
  harnesses?: readonly string[];
  /** Each registered project's origin and credential helpers; defaults to reading them with git. */
  pushCredentials?: () => Promise<ProjectPushCredential[]>;
  pushCredentialPaths?: PushCredentialPaths;
  /** The registered projects' keys and primary checkout paths; defaults to projects.yaml. */
  projects?: () => Promise<Array<{ project: string; path: string }>>;
}

async function registeredProjects(): Promise<Array<{ project: string; path: string }>> {
  const { listProjectsAsync } = await import('../../lib/projects.js');
  const projects = await listProjectsAsync().catch(() => []);
  return projects.filter(({ config }) => Boolean(config.path)).map(({ key, config }) => ({ project: key, path: config.path }));
}

/** Each project's main git dir, found from the filesystem: git would follow the commondir being checked. */
async function projectGitDirs(projects: Array<{ project: string; path: string }>): Promise<Array<{ project: string; gitDir: string }>> {
  const found = await Promise.all(projects.map(async ({ project, path }) => {
    const gitDir = await mainGitDirOf(path);
    return gitDir ? { project, gitDir } : null;
  }));
  return found.filter((entry): entry is { project: string; gitDir: string } => entry !== null);
}

async function registeredProjectPushCredentials(): Promise<ProjectPushCredential[]> {
  const { listProjectsAsync } = await import('../../lib/projects.js');
  const projects = await listProjectsAsync().catch(() => []);
  const found = await Promise.all(projects.map(async ({ key, config }) => {
    const read = config.path ? await readPushCredential(config.path) : null;
    return read ? { project: key, ...read } : null;
  }));
  return found.filter((entry): entry is ProjectPushCredential => entry !== null);
}

/** claude-code, plus every `harness:` value under `roles` and `models.providers` in the config. */
export function configuredHarnesses(config: YamlConfig | null): string[] {
  const found = new Set<string>(['claude-code']);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'harness' && typeof child === 'string' && child) found.add(child);
      else visit(child);
    }
  };
  visit(config?.roles);
  visit(config?.models?.providers);
  return [...found];
}

const HARNESS_CLASS_MESSAGE: Record<Exclude<HarnessAgentIsolation, 'os-sandbox'>, string> = {
  'write-sandbox': 'writes are sandboxed and the agent token is used, but the agent can read operator secrets',
  'harness-default': "runs in the harness's own default sandbox, which Overdeck does not configure; the agent token is used",
  none: 'no sandbox — the agent token is used, but the agent can read operator secrets',
};

function isolationClass(harness: string): HarnessAgentIsolation | null {
  try {
    return getHarnessBehavior(harness as RuntimeName).capabilities.agentIsolation;
  } catch {
    return null;
  }
}

export async function checkAgentIsolation(deps: AgentIsolationDoctorDeps = {}): Promise<CheckResult[]> {
  const config = deps.config === undefined ? loadGlobalConfig() : deps.config;
  let resolved: ReturnType<typeof readAgentIsolationConfig>;
  const ignoredAllowWrite: string[] = [];
  try {
    resolved = readAgentIsolationConfig(config, (message) => ignoredAllowWrite.push(message.replace(/^\[overdeck\] agents\.isolation\.allow_write: /, '')));
  } catch (error) {
    return [{ name: 'Agent isolation', status: 'error', message: (error as Error).message, fix: 'Fix agents.isolation in ~/.overdeck/config.yaml' }];
  }
  if (!resolved.enabled) {
    return [{
      name: 'Agent isolation',
      status: 'warn',
      message: 'off (agents.isolation.enabled: false) — pipeline agents can act as the operator on the dashboard',
      fix: 'Remove agents.isolation.enabled: false from ~/.overdeck/config.yaml',
    }];
  }

  const checks: CheckResult[] = [{ name: 'Agent isolation', status: 'ok', message: 'on' }];
  // Entries readAgentIsolationConfig drops (relative, or covering Overdeck's own files) are never writable.
  if (ignoredAllowWrite.length > 0) {
    checks.push({
      name: 'Agent isolation: allow_write',
      status: 'warn',
      message: ignoredAllowWrite.join('; '),
      fix: 'Remove or correct these agents.isolation.allow_write entries in ~/.overdeck/config.yaml',
    });
  }
  // A commondir that is not Overdeck's placeholder refuses every isolated launch in that repository.
  for (const { project, gitDir } of await projectGitDirs(await (deps.projects ?? registeredProjects)())) {
    const problem = await commondirProblem(gitDir);
    if (problem === null) continue;
    checks.push({
      name: `Shared git dir: ${project}`,
      status: 'error',
      message: `${problem}: isolated agents in ${project} are refused at launch`,
      fix: COMMONDIR_FIX,
    });
  }
  const platform = deps.platform ?? process.platform;
  const harnesses = deps.harnesses ?? configuredHarnesses(config);

  // Looks only (a launch also installs Overdeck's socat), against the roots every agent can write.
  const binaries = harnesses.includes('claude-code')
    ? await findClaudeSandboxBinaries({ install: false, writableRoots: sharedWritableRoots(getOverdeckHome(), resolved.allowWrite) }, { ...deps, platform })
    : null;
  if (binaries && 'refused' in binaries.guardNode) {
    checks.push({
      name: 'Write guard of isolated agents',
      status: 'error',
      message: `no usable Node.js (${binaries.guardNode.refused}): every isolated Claude Code agent is refused at launch`,
      fix: `Install Node.js where agents cannot write it, ${ISOLATION_ESCAPE_HATCH}`,
    });
  }
  if (binaries && platform === 'linux') {
    const socat = binaries.managedSocatDir ? "Overdeck's verified socat" : `socat (${binaries.linked.socat})`;
    checks.push(binaries.missing.length === 0
      ? { name: 'Claude Code sandbox', status: 'ok', message: `bwrap (${binaries.linked.bwrap}) and ${socat} found` }
      : {
          name: 'Claude Code sandbox',
          status: 'error',
          message: `missing ${binaries.missing.join(' and ')}${binaries.notes.length > 0 ? ` (${binaries.notes.join('; ')})` : ''}: every isolated Claude Code agent is refused at launch`,
          fix: SANDBOX_PREREQUISITE_FIX,
        });
    if ('refused' in binaries.guardNode) {
      checks.push({
        name: 'Write guard of isolated agents',
        status: 'error',
        message: `no usable Node.js (${binaries.guardNode.refused}): every isolated Claude Code agent is refused at launch`,
        fix: `Install Node.js where agents cannot write it, ${ISOLATION_ESCAPE_HATCH}`,
      });
    }
    // An isolated agent pushes its own branch; warn where the only credential is one the sandbox denies.
    const paths = deps.pushCredentialPaths ?? defaultPushCredentialPaths();
    for (const entry of await (deps.pushCredentials ?? registeredProjectPushCredentials)()) {
      const verdict = judgePushCredential(entry.remoteUrl, entry.helpers, paths);
      if (verdict.usable) continue;
      checks.push({
        name: `Agent push credential: ${entry.project}`,
        status: 'warn',
        message: `isolated agents cannot push ${entry.project}: ${verdict.reason}`,
        fix: 'Use an https origin and run `gh auth setup-git`, so pushes go through the gh credential helper',
      });
    }
  }
  if (platform !== 'linux') {
    checks.push({
      name: 'Dashboard peer rule',
      status: 'warn',
      message: 'off on this platform (needs /proc): a local process of an isolated agent can still mint a dashboard session',
    });
  }
  for (const harness of harnesses) {
    const cls = isolationClass(harness);
    if (cls === null || cls === 'os-sandbox') continue;
    checks.push({ name: `Agent isolation: ${harness}`, status: 'warn', message: `${harness}: ${HARNESS_CLASS_MESSAGE[cls]}` });
  }
  if (resolved.allowDocker) {
    checks.push({
      name: 'Docker access',
      status: 'warn',
      message: 'agents.isolation.allow_docker is true: isolated agents can reach the Docker socket (root-equivalent on most hosts)',
    });
  }
  return checks;
}
