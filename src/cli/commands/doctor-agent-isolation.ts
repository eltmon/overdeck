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
import { commondirProblem } from '../../lib/agent-isolation/commondir-check.js';
import { checkClaudeSandboxPrerequisites, ISOLATION_ESCAPE_HATCH } from '../../lib/agent-isolation/prerequisites.js';
import { defaultPushCredentialPaths, judgePushCredential, readPushCredential, type PushCredentialPaths } from '../../lib/agent-isolation/push-credential.js';
import { readAgentIsolationConfig } from '../../lib/agent-isolation/config.js';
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
  /** Each registered project's shared git dir (`git rev-parse --git-common-dir`); defaults to reading them with git. */
  sharedGitDirs?: () => Promise<Array<{ project: string; commonDir: string }>>;
}

async function registeredProjectGitDirs(): Promise<Array<{ project: string; commonDir: string }>> {
  const { listProjectsAsync } = await import('../../lib/projects.js');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const projects = await listProjectsAsync().catch(() => []);
  const found = await Promise.all(projects.map(async ({ key, config }) => {
    if (!config.path) return null;
    try {
      const { stdout } = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: config.path, timeout: 10_000 });
      return stdout.trim() ? { project: key, commonDir: stdout.trim() } : null;
    } catch {
      return null;
    }
  }));
  return found.filter((entry): entry is { project: string; commonDir: string } => entry !== null);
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
  try {
    resolved = readAgentIsolationConfig(config, () => undefined);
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
  // A commondir that is not Overdeck's placeholder refuses every isolated launch in that repository.
  for (const { project, commonDir } of await (deps.sharedGitDirs ?? registeredProjectGitDirs)()) {
    const problem = await commondirProblem(commonDir);
    if (problem === null) continue;
    checks.push({
      name: `Shared git dir: ${project}`,
      status: 'error',
      message: `${problem}: isolated agents in ${project} are refused at launch`,
      fix: 'Inspect the file, then remove it or replace its content with "." (the placeholder Overdeck creates)',
    });
  }
  const platform = deps.platform ?? process.platform;
  const harnesses = deps.harnesses ?? configuredHarnesses(config);

  if (platform === 'linux' && harnesses.includes('claude-code')) {
    const report = await checkClaudeSandboxPrerequisites({ ...deps, platform });
    checks.push(report.installCommand === null
      ? { name: 'Claude Code sandbox', status: 'ok', message: 'bwrap and socat found' }
      : {
          name: 'Claude Code sandbox',
          status: 'error',
          message: `missing ${report.missing.join(' and ')}: every isolated Claude Code agent is refused at launch`,
          fix: `${report.installCommand}, ${ISOLATION_ESCAPE_HATCH}`,
        });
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
