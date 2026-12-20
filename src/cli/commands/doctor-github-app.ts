/**
 * `pan doctor`: the `GitHub App` row (PAN-6896 WI-18). It compares the user's App with the same
 * list, through the same check, as Settings and the Needs-you item. No App is fine: Overdeck then
 * uses the gh login (FR-16).
 */
import { gitHubAppMissingCount, type GitHubAppCheck, type GitHubAppMissing, type GitHubAppSetupState } from '@overdeck/contracts';
import { checkGitHubApp } from '../../lib/github-app-check.js';
import { readAppSlug, readMissingAppFile, readSetupState } from '../../lib/github-app-credential-store.js';

// Structurally identical to doctor.ts's CheckResult; re-declared so this module does not import
// doctor.ts and form a cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface GitHubAppDoctorDeps {
  readState?: () => Promise<GitHubAppSetupState>;
  readMissingFile?: () => Promise<string | null>;
  readSlug?: () => Promise<string | null>;
  check?: () => Promise<GitHubAppCheck>;
}

const NAME = 'GitHub App';
const warn = (message: string, fix?: string): CheckResult => ({ name: NAME, status: 'warn', message, ...(fix ? { fix } : {}) });

/** `Checks (write)` for a permission, `Push event` for an event, as the optional-rows message names them. */
const optionalLabel = (row: GitHubAppMissing): string => (row.kind === 'event' ? `${row.label} event` : `${row.label} (${row.access})`);

function checkRow(check: GitHubAppCheck): CheckResult {
  if (check.error !== null) return warn(check.error);
  if (gitHubAppMissingCount(check) === 0) {
    const count = check.installations.length;
    const base = `${check.slug}, ${count} ${count === 1 ? 'installation' : 'installations'}, all required permissions and events`;
    const optional = [...(check.optionalMissing ?? []), ...check.installations.flatMap(({ optionalMissing }) => optionalMissing ?? [])];
    const message = optional.length === 0 ? base : `${base}. Optional, not granted: ${optional.map(optionalLabel).join(', ')}`;
    return { name: NAME, status: 'ok', message };
  }
  const messages: string[] = [];
  const fixes: string[] = [];
  const labels = (rows: GitHubAppCheck['missing']) => rows.map(({ label, kind }) => (kind === 'event' ? `${label} event` : label)).join(', ');
  if (check.missing.length > 0) {
    messages.push(`Missing: ${labels(check.missing)}`);
    fixes.push(`Open ${check.permissionsUrl}`);
  }
  for (const { account, missing, reviewUrl } of check.installations) {
    if (missing.length === 0) continue;
    messages.push(`Not accepted by ${account}: ${labels(missing)}`);
    fixes.push(`Accept at ${reviewUrl}`);
  }
  return warn(messages.join('. '), fixes.join('. '));
}

/** One row, also when the check itself fails. */
export async function checkGitHubAppRows(deps: GitHubAppDoctorDeps = {}): Promise<CheckResult[]> {
  try {
    const state = await (deps.readState ?? readSetupState)();
    switch (state) {
      case 'none':
        return [{ name: NAME, status: 'ok', message: 'Not connected (optional). Overdeck uses your gh login.', fix: 'pan github connect' }];
      case 'incomplete':
        return [warn(`${await (deps.readMissingFile ?? readMissingAppFile)()} is missing in ~/.overdeck/github-app/`, 'Put the file back in that folder')];
      case 'created': {
        const slug = await (deps.readSlug ?? readAppSlug)();
        return [warn(
          'Created but not installed on any repository',
          slug ? `Install it at https://github.com/apps/${slug}/installations/new` : 'Install it from https://github.com/settings/apps',
        )];
      }
      case 'connected':
        return [checkRow(await (deps.check ?? checkGitHubApp)())];
    }
  } catch (error) {
    return [warn(`Could not check the GitHub App: ${error instanceof Error ? error.message : String(error)}`)];
  }
}
