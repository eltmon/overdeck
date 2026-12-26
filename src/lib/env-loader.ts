/**
 * Environment Variable Loader
 *
 * Loads environment variables from ~/.overdeck.env into process.env.
 * This allows the settings system to access API keys configured in the .env file.
 */

import { readFileSync, existsSync } from 'fs';
import { readFile } from 'node:fs/promises';
import { join } from 'path';
import { homedir } from 'os';

/**
 * Path to the Overdeck environment file
 */
const ENV_FILE_PATH = join(homedir(), '.overdeck.env');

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
    const match = trimmed.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match) {
      const [, key, value] = match;
      // Remove surrounding quotes if present
      const cleanValue = value.replace(/^["']|["']$/g, '');
      result[key] = cleanValue;
    }
  }

  return result;
}

/**
 * A fresh read of ~/.overdeck.env; {} when the file is missing or unreadable.
 * The path is resolved at call time, so a changed HOME is honored.
 */
export async function readOverdeckEnvFile(): Promise<Record<string, string>> {
  try {
    return parseEnvFile(await readFile(join(homedir(), '.overdeck.env'), 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * The text of ~/.overdeck.env, or null when it is missing or unreadable. An isolated agent's sandbox
 * denies the file but still shows that it exists, so a caller must never check first and then read.
 * Synchronous for the CLI and the tracker resolver, whose callers are synchronous.
 */
export function readOverdeckEnvText(): string | null {
  try {
    return readFileSync(join(homedir(), '.overdeck.env'), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * The settings in ~/.overdeck.env that `pan` needs inside an isolated agent's sandbox, which cannot
 * read the file (PAN-7023). Never add a key, token or password here: sandboxed Bash sees the values.
 */
const SANDBOX_ENV_SETTINGS = ['GITHUB_REPOS', 'SHADOW_MODE', 'OVERDECK_DASHBOARD_URL', 'DASHBOARD_URL'] as const;

/** The `SANDBOX_ENV_SETTINGS` that ~/.overdeck.env sets, by name. */
export async function overdeckEnvSettings(): Promise<Record<string, string>> {
  const values = await readOverdeckEnvFile();
  return Object.fromEntries(SANDBOX_ENV_SETTINGS.flatMap((name) => (values[name] ? [[name, values[name]]] : [])));
}

/**
 * Load environment variables from ~/.overdeck.env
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

  if (!existsSync(ENV_FILE_PATH)) {
    return { ...result, error: `Env file not found: ${ENV_FILE_PATH}` };
  }

  try {
    const content = readFileSync(ENV_FILE_PATH, 'utf-8');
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
 * Get API keys from environment (after loading ~/.overdeck.env)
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
 * Get shadow mode setting from environment (after loading ~/.overdeck.env)
 * Returns true if SHADOW_MODE is set to 'true', '1', or 'yes' (case insensitive)
 */
export function getShadowModeFromEnv(): boolean {
  const value = process.env.SHADOW_MODE;
  if (!value) return false;
  return ['true', '1', 'yes'].includes(value.toLowerCase());
}
