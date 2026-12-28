/**
 * PAN-7439: who the `gh` user is on GitHub, asked once a day instead of by each reader in each process, and not in the
 * first 10 minutes of the server (PAN-7657).
 *
 * The answer is kept in `<OVERDECK_HOME>/github-quota/gh-login.json` under the first 16 hex digits of the token's
 * SHA-256, so another login is another answer. The token itself is never written, and the file never leaves this
 * computer.
 */
import { rememberCallers } from '../call-site.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { getGitHubQuotaDir } from './ledger.js';
import { runGh, type GhExecFn } from './run-gh.js';
import { goodSince } from './start-wait.js';
import { getGhUserToken } from './user-token.js';

export const GH_LOGIN_TTL_MS = 24 * 60 * 60_000;

export interface GhLogin { login: string; id: number }
interface KeptLogin extends GhLogin { key: string; at: number }

export interface GhLoginOptions {
  /** Who asks, for the ledger. */
  caller: GitHubQuotaCaller;
  exec?: GhExecFn;
  userToken?: () => Promise<string | null>;
}

let kept: KeptLogin | null = null;
const asking = new Map<string, Promise<GhLogin>>();

export function ghLoginFile(): string {
  return join(getGitHubQuotaDir(), 'gh-login.json');
}

function readLogin(text: string): GhLogin | null {
  const { login, id } = JSON.parse(text) as Partial<GhLogin>;
  return typeof login === 'string' && login !== '' && Number.isSafeInteger(id) ? { login, id: id! } : null;
}

const isGood = (entry: KeptLogin | null, key: string): entry is KeptLogin =>
  entry !== null && entry.key === key && entry.at <= Date.now() && entry.at + GH_LOGIN_TTL_MS > goodSince(Date.now());

async function readFileEntry(): Promise<KeptLogin | null> {
  try {
    const text = await readFile(ghLoginFile(), 'utf-8');
    const login = readLogin(text);
    const { key, at } = JSON.parse(text) as Partial<KeptLogin>;
    return login && typeof key === 'string' && typeof at === 'number' ? { ...login, key, at } : null;
  } catch {
    return null;
  }
}

async function writeFileEntry(entry: KeptLogin): Promise<void> {
  const temporary = `${ghLoginFile()}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(temporary), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    await rename(temporary, ghLoginFile());
  } catch {
    // Without the disk the answer still holds for this process.
  }
}

async function ask(key: string, { caller, exec }: GhLoginOptions): Promise<GhLogin> {
  const { stdout } = await runGh(['api', 'user'], { caller, timeout: 15_000, ...(exec ? { exec } : {}) });
  const login = readLogin(stdout);
  if (!login) throw new Error('GitHub named no login for the gh user');
  kept = { ...login, key, at: Date.now() };
  await writeFileEntry(kept);
  return login;
}

/** The `gh` user; null when `gh` has no login. Throws when GitHub did not say, and then nothing is kept. */
export async function ghLogin(options: GhLoginOptions): Promise<GhLogin | null> {
  const token = await (options.userToken ?? getGhUserToken)();
  if (token === null) return null;
  const key = createHash('sha256').update(token).digest('hex').slice(0, 16);
  if (!isGood(kept, key)) kept = await readFileEntry();
  if (isGood(kept, key)) return { login: kept.login, id: kept.id };
  let running = asking.get(key);
  if (!running) {
    running = rememberCallers(() => ask(key, options)).finally(() => { asking.delete(key); });
    asking.set(key, running);
  }
  return running;
}

/** Forget what is in memory (tests only). */
export function resetGhLoginForTests(): void {
  kept = null;
  asking.clear();
}
