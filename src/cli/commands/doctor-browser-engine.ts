// PAN-6336: the browser engine (Playwright's Chromium) and the last failed install attempt.

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-socat.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

import { readEngineInstallRecord, resolveHostEngine, type EngineInstallRecord } from '../../lib/browser/engine-installer.js';
import type { BrowserEngineResolution } from '../../lib/browser/engine.js';

const NAME = 'Browser engine';

/**
 * One row: ok with the Chromium version, provider and path; otherwise the resolution message.
 * A missing engine also names the last failed install attempt from the install record, and
 * `pan sync` as the fix (it downloads the engine).
 */
export async function checkBrowserEngine(
  deps: {
    resolve?: () => Promise<BrowserEngineResolution>;
    readRecord?: () => Promise<EngineInstallRecord | null>;
  } = {},
): Promise<CheckResult[]> {
  let resolved: BrowserEngineResolution;
  try {
    resolved = await (deps.resolve ?? resolveHostEngine)();
  } catch (error) {
    return [{ name: NAME, status: 'warn', message: `Could not check the browser engine: ${error instanceof Error ? error.message : String(error)}` }];
  }
  if (resolved.ok) {
    return [{ name: NAME, status: 'ok', message: `Chromium ${resolved.version ?? '(unknown version)'} (${resolved.provider}) at ${resolved.executablePath}` }];
  }
  if (resolved.reason !== 'engine_not_installed') return [{ name: NAME, status: 'warn', message: resolved.message }];
  const record = await (deps.readRecord ?? (() => readEngineInstallRecord()))().catch(() => null);
  const lastAttempt =
    record !== null && !record.ok ? ` Last install attempt ${record.finishedAt} failed: ${record.message ?? 'no output'}.` : '';
  return [{ name: NAME, status: 'warn', message: `${resolved.message}${lastAttempt}`, fix: 'pan sync' }];
}
