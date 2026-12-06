import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CONFIG_LOCK_RETRY_DELAY_MS = 25;
const CONFIG_WRITE_ATTEMPTS = 3;

interface ProcessError extends Error {
  code?: number | string;
  stderr?: string;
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
    return stdout.split('\n').filter((value) => value.length > 0);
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
): Promise<void> {
  for (let attempt = 1; attempt <= CONFIG_WRITE_ATTEMPTS; attempt += 1) {
    const values = await readConfigValues(repoRoot, key);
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
    }
  }
}

/** Ensure a feature branch tracks the same-named branch on origin. */
export async function configureFeatureBranchUpstream(
  repoRoot: string,
  branch: string,
): Promise<void> {
  await ensureConfigValue(repoRoot, `branch.${branch}.remote`, 'origin');
  await ensureConfigValue(repoRoot, `branch.${branch}.merge`, `refs/heads/${branch}`);
}
