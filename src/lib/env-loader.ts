/**
 * Environment Variable Loader
 *
 * Loads environment variables from this home's .overdeck.env into process.env.
 * This allows the settings system to access API keys configured in the .env file.
 *
 * "The env file" is `userAccess().envFile` (PAN-7850): ~/.overdeck.env in the user's home, and
 * `<OVERDECK_HOME>/.overdeck.env` in another one.
 */

import { readFileSync, existsSync } from 'fs';
import { readFile } from 'node:fs/promises';
import { displayPath } from './projects/path-containment.js';
import { applyOwnSignIns, NO_SIGN_IN, SHELL_LEFT_OUT, TRACKER_VARIABLES, userAccess } from './user-access.js';

/**
 * Parse a .env file content into key-value pairs
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const line of content.split('\n')) {
    // Skip empty lines and comments
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // Parse KEY=VALUE format
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) {
      const [, key, value] = match;
      // Remove surrounding quotes if present
      const cleanValue = value.trim().replace(/^["']|["']$/g, '');
      result[key] = cleanValue;
    }
  }

  return result;
}

/**
 * A fresh read of the env file; {} when the file is missing or unreadable.
 * The path is resolved at call time, so a changed HOME is honored.
 */
export async function readOverdeckEnvFile(): Promise<Record<string, string>> {
  try {
    return parseEnvFile(await readFile(userAccess().envFile, 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * The text of the env file, or null when it is missing or unreadable. An isolated agent's sandbox
 * denies the file but still shows that it exists, so a caller must never check first and then read.
 * Synchronous for the CLI and the tracker resolver, whose callers are synchronous.
 */
export function readOverdeckEnvText(): string | null {
  try {
    return readFileSync(userAccess().envFile, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * The settings in the env file that `pan` needs inside an isolated agent's sandbox, which cannot
 * read the file (PAN-7023). Never add a key, token or password here: sandboxed Bash sees the values.
 */
const SANDBOX_ENV_SETTINGS = ['GITHUB_REPOS', 'SHADOW_MODE', 'OVERDECK_DASHBOARD_URL', 'DASHBOARD_URL'] as const;

/** The `SANDBOX_ENV_SETTINGS` that the env file sets, by name. */
export async function overdeckEnvSettings(): Promise<Record<string, string>> {
  const values = await readOverdeckEnvFile();
  return Object.fromEntries(SANDBOX_ENV_SETTINGS.flatMap((name) => (values[name] ? [[name, values[name]]] : [])));
}

/**
 * Makes `env` hold only the access this process may use (PAN-7850); the CLI and the dashboard call it
 * before anything else reads a token. An other home drops the shell's `TRACKER_VARIABLES`, unless its
 * `user_access` names `shell` or this is a sandboxed agent. Then the env file is loaded: a variable that
 * is already set wins, also when it is empty. Last, `gh` and `glab` get the folders of this home.
 * Returns the names it dropped.
 */
export function applyUserAccess(env: NodeJS.ProcessEnv = process.env): string[] {
  const access = userAccess();
  const isIsolated = env.OVERDECK_ISOLATED === '1';
  // The stand-in of the process that started this one: a sign-in may exist by now.
  if (!isIsolated) for (const name of ['GH_TOKEN', 'GITLAB_TOKEN']) if (env[name] === NO_SIGN_IN) delete env[name];
  // An empty variable gives no access, so it stays and keeps its meaning.
  const dropped = isIsolated || access.takes.has('shell') ? [] : TRACKER_VARIABLES.filter((name) => env[name]);
  const before = { ...env };
  for (const name of dropped) delete env[name];
  try {
    for (const [name, value] of Object.entries(parseEnvFile(readFileSync(access.envFile, 'utf-8')))) {
      if (env[name] === undefined) env[name] = value;
    }
  } catch (error) {
    // A sandbox denies the file on purpose (PAN-7023), and a home may have none.
    if (!isIsolated && existsSync(access.envFile)) {
      console.warn(`Warning: Failed to load ${displayPath(access.envFile)}:`, (error as Error).message);
    }
  }
  if (!isIsolated) {
    // A value that is also in this home's file came from the process that started this one, not from the shell.
    const leftOut = new Set([...(env[SHELL_LEFT_OUT]?.split(',') ?? []), ...dropped.filter((name) => env[name] !== before[name])]);
    delete env[SHELL_LEFT_OUT];
    if (!access.takes.has('shell') && leftOut.size > 0) env[SHELL_LEFT_OUT] = [...leftOut].join(',');
    applyOwnSignIns(env);
  }
  return dropped;
}

/**
 * Load environment variables from the env file
 * Does not override existing environment variables.
 *
 * @returns Object with loaded variables and any errors
 */
export function loadOverdeckEnv(): {
  loaded: string[];
  skipped: string[];
  error?: string;
} {
  const result = {
    loaded: [] as string[],
    skipped: [] as string[],
  };

  const { envFile } = userAccess();
  if (!existsSync(envFile)) {
    return { ...result, error: `Env file not found: ${envFile}` };
  }

  try {
    const content = readFileSync(envFile, 'utf-8');
    const envVars = parseEnvFile(content);

    for (const [key, value] of Object.entries(envVars)) {
      if (process.env[key]) {
        // Don't override existing env vars
        result.skipped.push(key);
      } else {
        process.env[key] = value;
        result.loaded.push(key);
      }
    }

    return result;
  } catch (error: any) {
    return { ...result, error: `Failed to load env file: ${error.message}` };
  }
}

/**
 * Get API keys from environment (after loading the env file)
 */
export function getApiKeysFromEnv(): {
  openai?: string;
  google?: string;
  kimi?: string;
  openrouter?: string;
  nous?: string;
  quantumllama?: string;
} {
  return {
    openai: process.env.OPENAI_API_KEY,
    google: process.env.GOOGLE_API_KEY,
    kimi: process.env.KIMI_CODING_API_KEY || process.env.KIMI_API_KEY,
    openrouter: process.env.OPENROUTER_API_KEY,
    nous: process.env.NOUS_API_KEY,
    quantumllama: process.env.QUANTUMLLAMA_API_KEY,
  };
}

/**
 * Get shadow mode setting from environment (after loading the env file)
 * Returns true if SHADOW_MODE is set to 'true', '1', or 'yes' (case insensitive)
 */
export function getShadowModeFromEnv(): boolean {
  const value = process.env.SHADOW_MODE;
  if (!value) return false;
  return ['true', '1', 'yes'].includes(value.toLowerCase());
}
