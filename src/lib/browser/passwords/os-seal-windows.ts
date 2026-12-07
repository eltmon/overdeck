/**
 * Windows key store for the saved-password master key (PAN-6046 PRD D-3, CP-10.2): a DPAPI blob in
 * `<passwordsDir>/master-key.dpapi` (base64 of `ProtectedData.Protect(key, null, CurrentUser)`),
 * which only the same Windows user can open. PowerShell runs with `-NoProfile -NonInteractive` and
 * gets the base64 payload on stdin (the P9 D-6 pattern of `unwrapWindowsDpapiKey`), never in its
 * arguments. A blob that no longer opens is `unreadable` (os-seal answers `keyLost`) and is never
 * replaced. Unit-tested over an injected runner; a live run on Windows is pending (CP-10.2).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { decodeMasterKey, type OsKeyStore } from './key-store.js';
import type { RunProcess } from './run-process.js';

export const WINDOWS_KEY_FILE = 'master-key.dpapi';
const POWERSHELL_TIMEOUT_MS = 30_000;

const dpapiScript = (operation: 'Protect' | 'Unprotect') =>
  'Add-Type -AssemblyName System.Security;' +
  '$value=[Console]::In.ReadToEnd();' +
  '$bytes=[Convert]::FromBase64String($value.Trim());' +
  `$out=[Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);` +
  '[Console]::Out.Write([Convert]::ToBase64String($out))';

const powershellPath = (env: NodeJS.ProcessEnv): string => {
  const windowsRoot = env.SystemRoot ?? env.WINDIR;
  return windowsRoot ? `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';
};

export function windowsKeyStore(deps: {
  readonly passwordsDir: string;
  readonly run: RunProcess;
  readonly env: NodeJS.ProcessEnv;
}): OsKeyStore {
  const file = join(deps.passwordsDir, WINDOWS_KEY_FILE);
  const dpapi = (operation: 'Protect' | 'Unprotect', base64: string) =>
    deps.run(
      powershellPath(deps.env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', dpapiScript(operation)],
      Buffer.from(base64, 'utf8'),
      POWERSHELL_TIMEOUT_MS,
    );
  return {
    read: async () => {
      let blob: string;
      try {
        blob = await readFile(file, 'utf8');
      } catch (error) {
        return { ok: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable' };
      }
      let result;
      try {
        result = await dpapi('Unprotect', blob);
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      if (result.code !== 0) return { ok: false, reason: 'unreadable' };
      const key = decodeMasterKey(result.stdout);
      return key ? { ok: true, key } : { ok: false, reason: 'unreadable' };
    },
    write: async (key) => {
      let result;
      try {
        result = await dpapi('Protect', key.toString('base64'));
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      const blob = result.stdout.trim();
      if (result.code !== 0 || blob === '') return { ok: false, reason: 'unavailable' };
      const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
      try {
        await mkdir(deps.passwordsDir, { recursive: true, mode: 0o700 });
        await writeFile(temp, blob, { mode: 0o600 });
        await rename(temp, file);
        return { ok: true };
      } catch {
        await rm(temp, { force: true }).catch(() => undefined);
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}
