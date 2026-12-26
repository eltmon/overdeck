/**
 * Antigravity CLI doctor check (antigravity ACP harness, PAN-5587 FR-11; PAN-6434 FR-4).
 * Kept beside doctor-grok.ts so doctor.ts stays under the file-size ceiling.
 * A ready row names the method in use: google-sign-in, gemini-api-key or agent-platform.
 */
import {
  ANTIGRAVITY_AUTH_REQUIRED,
  readAntigravityAuthStatus,
  type AntigravityAuthMethod,
} from '../../lib/antigravity-auth.js';
import {
  checkSystemPrerequisite,
  type PrerequisiteProbe,
  type PrerequisiteResolver,
} from '../../lib/system-prerequisites.js';

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-grok.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export async function checkAntigravity(
  probe?: PrerequisiteProbe,
  resolver?: PrerequisiteResolver,
  readStatus: () => Promise<{ ready: boolean; method: AntigravityAuthMethod | null }> = () => readAntigravityAuthStatus(),
): Promise<CheckResult[]> {
  const agy = await checkSystemPrerequisite('agy', probe, resolver);
  if (!agy.found) {
    return [{
      name: agy.name,
      status: 'warn',
      message: 'Not installed (optional ACP harness)',
      fix: `Install: ${agy.install.linux}, then sign in with agy login or set a Gemini API key.`,
    }];
  }

  let status: { ready: boolean; method: AntigravityAuthMethod | null };
  try {
    status = await readStatus();
  } catch (error) {
    // A config read or parse failure is a doctor finding, not a crash of the whole report.
    return [{
      name: agy.name,
      status: 'warn',
      message: `Could not check credentials: ${error instanceof Error ? error.message : String(error)}`,
      fix: ANTIGRAVITY_AUTH_REQUIRED,
    }];
  }
  if (!status.ready) {
    return [{
      name: agy.name,
      status: 'warn',
      message: 'No usable credential for the Antigravity credential setting',
      fix: ANTIGRAVITY_AUTH_REQUIRED,
    }];
  }

  return [{
    name: agy.name,
    status: 'ok',
    message: `${agy.version ?? 'Installed (version unknown)'}, auth ${status.method}`,
  }];
}
