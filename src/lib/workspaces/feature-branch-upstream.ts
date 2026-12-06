import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CONFIG_LOCK_RETRY_DELAY_MS = 25;
const CONFIG_WRITE_ATTEMPTS = 3;

interface ProcessError extends Error {
  code?: number | string;
  stderr?: string;
}

interface UpstreamState {
  remote: string[];
  merge: string[];
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const processError = error as ProcessError;
  return `${processError.message}\n${processError.stderr ?? ''}`;
}

function isMissingConfigValue(error: unknown): boolean {
  return typeof (error as ProcessError | undefined)?.code === 'number'
    && (error as ProcessError).code === 1;
}

function isConfigLockError(error: unknown): boolean {
  return errorText(error).includes('could not lock config file');
}

async function readConfigValues(repoRoot: string, key: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['config', '--get-all', key],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
    const values = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
    return values.split('\n');
  } catch (error) {
    if (isMissingConfigValue(error)) return [];
    throw error;
  }
}

function isExpectedValue(values: readonly string[], expected: string): boolean {
  return values.length === 1 && values[0] === expected;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureConfigValue(
  repoRoot: string,
  key: string,
  expected: string,
  initialValues: string[],
): Promise<void> {
  let values = initialValues;
  for (let attempt = 1; attempt <= CONFIG_WRITE_ATTEMPTS; attempt += 1) {
    if (isExpectedValue(values, expected)) return;

    try {
      await execFileAsync(
        'git',
        ['config', '--replace-all', key, expected],
        { cwd: repoRoot, encoding: 'utf-8' },
      );
      return;
    } catch (error) {
      if (!isConfigLockError(error)) throw error;
      if (attempt === CONFIG_WRITE_ATTEMPTS) {
        throw new Error(
          `Failed to configure ${key} in ${repoRoot} after ${CONFIG_WRITE_ATTEMPTS} attempts: ${errorText(error).trim()}`,
          { cause: error },
        );
      }
      await delay(CONFIG_LOCK_RETRY_DELAY_MS);
      values = await readConfigValues(repoRoot, key);
    }
  }
}

async function readUpstreamState(repoRoot: string, branch: string): Promise<UpstreamState> {
  return {
    remote: await readConfigValues(repoRoot, `branch.${branch}.remote`),
    merge: await readConfigValues(repoRoot, `branch.${branch}.merge`),
  };
}

function isExpectedState(state: UpstreamState, branch: string): boolean {
  return isExpectedValue(state.remote, 'origin')
    && isExpectedValue(state.merge, `refs/heads/${branch}`);
}

async function configureFromState(
  repoRoot: string,
  branch: string,
  state: UpstreamState,
): Promise<void> {
  await ensureConfigValue(repoRoot, `branch.${branch}.remote`, 'origin', state.remote);
  await ensureConfigValue(
    repoRoot,
    `branch.${branch}.merge`,
    `refs/heads/${branch}`,
    state.merge,
  );
}

/** Ensure a feature branch tracks the same-named branch on origin. */
export async function configureFeatureBranchUpstream(
  repoRoot: string,
  branch: string,
): Promise<void> {
  await configureFromState(repoRoot, branch, await readUpstreamState(repoRoot, branch));
}

/** Repair writable issue-workspace roots that are on their expected feature branch. */
export async function repairWorkspaceFeatureBranchUpstreams(
  issueId: string,
  workspacePath: string,
): Promise<void> {
  const { resolveWorkspaceRepoRoots } = await import('../project-repos.js');
  const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);

  for (const root of roots) {
    if (root.degradedPolyrepo) continue;

    let currentBranch: string;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['branch', '--show-current'],
        { cwd: root.dir, encoding: 'utf-8' },
      );
      currentBranch = stdout.trim();
    } catch {
      continue;
    }
    if (currentBranch !== root.sourceBranch) continue;

    let state: UpstreamState;
    try {
      state = await readUpstreamState(root.dir, root.sourceBranch);
    } catch {
      continue;
    }
    if (isExpectedState(state, root.sourceBranch)) continue;

    try {
      await configureFromState(root.dir, root.sourceBranch, state);
    } catch (error) {
      throw new Error(
        `Failed to repair feature upstream for ${root.repoKey} (${root.dir}): ${errorText(error).trim()}`,
        { cause: error },
      );
    }
  }
}
