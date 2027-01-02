/**
 * Grok Build sign-in status (PAN-5078 D7), read from the credentials `grok
 * login` saves in ~/.grok/auth.json. No subprocess: `grok models` reports "not
 * authenticated" even when ACP auth succeeds, and `grok whoami` needs a TTY.
 * The launch-time ACP `authenticate` call stays the authoritative check.
 * Never logs or returns a token value.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface GrokSignIn {
  readonly signedIn: boolean;
  /** `other-version`: the file holds only a sign-in that this CLI version does not read. */
  readonly reason: 'ok' | 'missing' | 'unreadable' | 'no-credential' | 'expired' | 'other-version';
}

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * PAN-8565: CLI 2.x signs in anew. It reads the scope `cursor::session` and
 * no 1.x scope (its own log, 2.0.31), and 1.x reads no `cursor::` scope.
 * With no version to go by, any entry counts.
 */
function readsScope(scope: string, cliVersion: string | null | undefined): boolean {
  if (!cliVersion) return true;
  return /^(grok )?2\./.test(cliVersion) ? scope === 'cursor::session' : !scope.startsWith('cursor::');
}

export async function readGrokSignIn(home = homedir(), now = new Date(), cliVersion?: string | null): Promise<GrokSignIn> {
  let raw: string;
  try {
    raw = await readFile(join(home, '.grok', 'auth.json'), 'utf8');
  } catch (error) {
    return { signedIn: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { signedIn: false, reason: 'unreadable' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { signedIn: false, reason: 'unreadable' };
  }

  const entries = Object.entries(parsed).filter(
    (entry): entry is [string, Record<string, unknown>] => typeof entry[1] === 'object' && entry[1] !== null && nonEmptyString((entry[1] as Record<string, unknown>).key),
  );
  if (entries.length === 0) return { signedIn: false, reason: 'no-credential' };
  const credentials = entries.filter(([scope]) => readsScope(scope, cliVersion)).map(([, entry]) => entry);
  if (credentials.length === 0) return { signedIn: false, reason: 'other-version' };

  // Tokens last 7 days; OIDC sign-ins refresh silently through refresh_token.
  const usable = credentials.some((entry) => {
    const expiresAt = typeof entry.expires_at === 'string' ? Date.parse(entry.expires_at) : Number.NaN;
    return expiresAt > now.getTime() || nonEmptyString(entry.refresh_token);
  });
  return usable ? { signedIn: true, reason: 'ok' } : { signedIn: false, reason: 'expired' };
}
