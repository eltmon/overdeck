import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getPiAuthPath,
  readPiCodexCredential,
  getPiCodexAuthStatus,
} from '../pi-codex-auth.js';

/**
 * The module reads ~/.pi/agent/auth.json via os.homedir(), which on POSIX
 * honors $HOME — so pointing $HOME at a temp dir fully sandboxes these tests.
 * We never exercise the real refresh/login network paths here.
 */
describe('pi-codex-auth', () => {
  let home: string;
  let prevHome: string | undefined;

  function writeAuth(content: unknown): void {
    const dir = join(home, '.pi', 'agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'auth.json'), JSON.stringify(content), 'utf-8');
  }

  beforeEach(() => {
    prevHome = process.env['HOME'];
    home = mkdtempSync(join(tmpdir(), 'pi-auth-home-'));
    process.env['HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves the auth path under the home dir', () => {
    expect(getPiAuthPath()).toBe(join(home, '.pi', 'agent', 'auth.json'));
  });

  it('reports missing when there is no auth.json', async () => {
    expect(readPiCodexCredential()).toBeNull();
    expect(await getPiCodexAuthStatus()).toEqual({ status: 'missing' });
  });

  it('reports missing when openai-codex is absent', async () => {
    writeAuth({ 'some-other-provider': { type: 'oauth', access: 'x', refresh: 'y', expires: Date.now() + 1e9, accountId: 'a' } });
    expect(readPiCodexCredential()).toBeNull();
    expect((await getPiCodexAuthStatus()).status).toBe('missing');
  });

  it('reports ok for an unexpired token', async () => {
    const expires = Date.now() + 6 * 60 * 60 * 1000;
    writeAuth({ 'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires, accountId: 'acct' } });
    const cred = readPiCodexCredential();
    expect(cred?.accountId).toBe('acct');
    expect(await getPiCodexAuthStatus()).toEqual({ status: 'ok', expiresAt: expires });
  });

  it('reports expired (refresh not attempted) for a past-expiry token', async () => {
    const expires = Date.now() - 60 * 60 * 1000;
    writeAuth({ 'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires, accountId: 'acct' } });
    expect(await getPiCodexAuthStatus()).toEqual({ status: 'expired', expiresAt: expires, refreshFailed: false });
  });

  it('shares one refresh between callers at the same time (PAN-8535)', async () => {
    // A stand-in for the installed `pi`: its refresh accepts each refresh token once, as OpenAI can.
    const oauth = join(home, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'utils', 'oauth');
    mkdirSync(oauth, { recursive: true });
    mkdirSync(join(home, 'bin'), { recursive: true });
    writeFileSync(join(home, 'bin', 'pi'), '');
    writeFileSync(join(home, 'package.json'), '{"type":"module"}');
    writeFileSync(join(oauth, 'openai-codex.js'), `
      const used = new Set();
      export async function refreshOpenAICodexToken(token) {
        if (used.has(token)) throw new Error('used');
        used.add(token);
        return { access: 'new', refresh: 'next', expires: Date.now() + 3600000, accountId: 'acct' };
      }
      export async function loginOpenAICodexDeviceCode() {}
    `);
    vi.stubEnv('PATH', join(home, 'bin'));
    writeAuth({ 'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires: 1, accountId: 'acct' } });

    const answers = await Promise.all([1, 2].map(() => getPiCodexAuthStatus({ refreshIfExpired: true })));

    expect(answers.map((answer) => answer.status)).toEqual(['ok', 'ok']);
    vi.unstubAllEnvs();
  });

  it('ignores a malformed credential', async () => {
    writeAuth({ 'openai-codex': { type: 'oauth', expires: Date.now() + 1e9 } }); // no access/refresh
    expect(readPiCodexCredential()).toBeNull();
    expect((await getPiCodexAuthStatus()).status).toBe('missing');
  });
});
