// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-ollama.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}
import type { NormalizedConfig } from '../../lib/config-yaml/schema.js';
import { managedSemgrepPath, readSemgrepVersion, SEMGREP_VERSION } from '../../lib/semgrep/install.js';
import { loadSemgrepPlatformContext, type SemgrepPlatformContext } from '../../lib/semgrep/platform.js';

export const SEMGREP_REGISTRY_PROBE_URL = 'https://semgrep.dev/c/p/default';
const REGISTRY_TIMEOUT_MS = 5_000;
const PLATFORM_TIMEOUT_MS = 5_000;

export interface CheckSemgrepOptions {
  config: NormalizedConfig;
  platform?: NodeJS.Platform;
  readVersion?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  platformFetchImpl?: typeof fetch;
  loadPlatformContext?: () => Promise<SemgrepPlatformContext>;
}

/**
 * Report on the opt-in Semgrep SAST install, but only when the feature is on —
 * every extra `pan doctor` row costs an operator attention they could spend on a
 * real one, and this one has no reason to exist while security.semgrep.enabled is
 * false.
 */
export async function checkSemgrep(options: CheckSemgrepOptions): Promise<CheckResult[]> {
  if (!options.config.security.semgrep.enabled) return [];

  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return [{
      name: 'Semgrep',
      status: 'warn',
      message: 'Enabled, but Semgrep support is Linux and macOS only',
    }];
  }

  const checks: CheckResult[] = [];
  const readVersion = options.readVersion ?? (() => readSemgrepVersion(managedSemgrepPath()));
  const version = await readVersion();

  if (version === null) {
    checks.push({
      name: 'Semgrep',
      status: 'error',
      message: 'Enabled, but not installed at ~/.overdeck/bin/semgrep',
      fix: 'pan sync',
    });
  } else if (version !== SEMGREP_VERSION) {
    checks.push({
      name: 'Semgrep',
      status: 'warn',
      message: `Installed ${version}, expected ${SEMGREP_VERSION}`,
      fix: 'pan sync',
    });
  } else {
    checks.push({
      name: 'Semgrep',
      status: 'ok',
      message: `${SEMGREP_VERSION} (pinned)`,
    });
  }

  checks.push(await checkSemgrepRegistry(options.fetchImpl));
  if (options.config.security.semgrep.tier === 'platform') {
    try {
      const context = await (options.loadPlatformContext ?? loadSemgrepPlatformContext)();
      if (context.semgrep.tier === 'platform') {
        checks.push(await checkSemgrepPlatform(context, options.platformFetchImpl));
      }
    } catch {
      checks.push(platformUnavailable());
    }
  }
  return checks;
}

function platformUnavailable(): CheckResult {
  return {
    name: 'Semgrep Platform',
    status: 'warn',
    message: 'Semgrep Platform token validation is unavailable',
    fix: 'Check network access and run pan doctor again',
  };
}

async function checkSemgrepPlatform(
  context: SemgrepPlatformContext,
  fetchImpl: typeof fetch = fetch,
): Promise<CheckResult> {
  if (!context.token) {
    return {
      name: 'Semgrep Platform',
      status: 'error',
      message: 'Semgrep Platform token is not configured',
      fix: 'Set api_keys.semgrep in ~/.overdeck/config.yaml or SEMGREP_APP_TOKEN',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLATFORM_TIMEOUT_MS);
  try {
    const url = `${context.appUrl.replace(/\/+$/, '')}/api/agent/deployments/current`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${context.token}` },
      signal: controller.signal,
    });
    if (response.ok) {
      return { name: 'Semgrep Platform', status: 'ok', message: 'Platform token is valid' };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        name: 'Semgrep Platform',
        status: 'error',
        message: 'Semgrep Platform token is invalid',
        fix: 'Replace api_keys.semgrep or SEMGREP_APP_TOKEN, then run pan doctor again',
      };
    }
    return platformUnavailable();
  } catch {
    return platformUnavailable();
  } finally {
    clearTimeout(timer);
  }
}

/** A bare `HEAD` to semgrep.dev — sends no code and no project data. */
async function checkSemgrepRegistry(fetchImpl: typeof fetch = fetch): Promise<CheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(SEMGREP_REGISTRY_PROBE_URL, { method: 'HEAD', signal: controller.signal });
    if (response.ok || (response.status >= 300 && response.status < 400)) {
      return { name: 'Semgrep registry', status: 'ok', message: 'semgrep.dev reachable' };
    }
    return {
      name: 'Semgrep registry',
      status: 'warn',
      message: 'semgrep.dev unreachable — registry rule packs such as p/default cannot be downloaded',
      fix: 'Check network access to https://semgrep.dev',
    };
  } catch {
    return {
      name: 'Semgrep registry',
      status: 'warn',
      message: 'semgrep.dev unreachable — registry rule packs such as p/default cannot be downloaded',
      fix: 'Check network access to https://semgrep.dev',
    };
  } finally {
    clearTimeout(timer);
  }
}
