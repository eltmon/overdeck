/**
 * PAN-7439: the GitHub App's installation tokens, kept beside the App's key in `<APP_DIR>/tokens.json` (mode 0600), so
 * a restart, the Deacon, a worker or a `pan` command mints none while an earlier token is good. Isolated agents
 * cannot read that folder.
 *
 * Only a process with the home that holds the folder uses the file: a test or a peer home must not touch the real App.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { getOverdeckHome } from './paths.js';

export interface StoredToken { token: string; expiresAt: string }

interface TokenFile { appId: string; tokens: Record<string, StoredToken> }

function isToken(value: unknown): value is StoredToken {
  const { token, expiresAt } = (value ?? {}) as Partial<StoredToken>;
  return typeof token === 'string' && token !== '' && typeof expiresAt === 'string';
}

export class AppTokenStore {
  readonly #file: string;
  readonly #mayUse: () => boolean;
  #read: { stamp: string; content: TokenFile | null } | null = null;

  constructor(appDir: string, mayUse: () => boolean = () => resolve(getOverdeckHome()) === dirname(appDir)) {
    this.#file = join(appDir, 'tokens.json');
    this.#mayUse = mayUse;
  }

  /** The stored token of the installation, whatever its age; null for another App, or without a file. */
  get(appId: string, installationId: string): StoredToken | null {
    return this.#tokens(appId)[installationId] ?? null;
  }

  set(appId: string, installationId: string, token: StoredToken): void {
    this.#save({ appId, tokens: { ...this.#tokens(appId), [installationId]: token } });
  }

  /** Drops this very token. One that another process minted since stays. */
  forget(token: string): void {
    const content = this.#load();
    if (!content) return;
    const kept = Object.entries(content.tokens).filter(([, entry]) => entry.token !== token);
    if (kept.length < Object.keys(content.tokens).length) this.#save({ ...content, tokens: Object.fromEntries(kept) });
  }

  #tokens(appId: string): Record<string, StoredToken> {
    const content = this.#load();
    return content?.appId === appId ? content.tokens : {};
  }

  /** Read again only when another process changed the file. */
  #load(): TokenFile | null {
    if (!this.#mayUse()) return null;
    const stamp = this.#stamp();
    if (this.#read?.stamp !== stamp) this.#read = { stamp, content: this.#parse() };
    return this.#read.content;
  }

  #stamp(): string {
    try {
      const { ino, mtimeMs, size } = statSync(this.#file);
      return `${ino}:${mtimeMs}:${size}`;
    } catch {
      return 'missing';
    }
  }

  #parse(): TokenFile | null {
    try {
      const { appId, tokens } = JSON.parse(readFileSync(this.#file, 'utf-8')) as Partial<TokenFile>;
      if (typeof appId !== 'string') return null;
      return { appId, tokens: Object.fromEntries(Object.entries(tokens ?? {}).filter(([, entry]) => isToken(entry))) };
    } catch {
      return null; // Nothing stored yet, or a torn file: mint.
    }
  }

  #save(content: TokenFile): void {
    if (!this.#mayUse()) return;
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.#file);
    } catch {
      // Without the disk the token still holds for this process.
      rmSync(temporary, { force: true });
    }
    this.#read = null;
  }
}
