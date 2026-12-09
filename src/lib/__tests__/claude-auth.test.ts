/**
 * Tests for parseOAuthPayload (PAN-593)
 * Migrated to Effect in PAN-1249 wave-0.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { parseOAuthPayload, readClaudeAccountEmail, readClaudeSignInIdentity } from '../claude-auth.js';
import { ClaudeCredentialParseError } from '../errors.js';

async function runProgram<A, E>(effect: Effect.Effect<A, E, never>): Promise<A> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

async function runProgramFail<A, E>(effect: Effect.Effect<A, E, never>): Promise<E> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit))
    throw new Error('Expected effect to fail, got: ' + JSON.stringify(exit.value));
  return Cause.squash(exit.cause) as E;
}

describe('parseOAuthPayload', () => {
  it('returns loggedIn: true with valid credentials', async () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-xxx',
        subscriptionType: 'max',
        rateLimitTier: 'default_claude_max_20x',
        expiresAt: Date.now() + 3600_000,
      },
    });
    const result = await runProgram(parseOAuthPayload(raw));
    expect(result.loggedIn).toBe(true);
    expect(result.expired).toBe(false);
    expect(result.subscriptionType).toBe('max');
    expect(result.rateLimitTier).toBe('default_claude_max_20x');
  });

  it('returns loggedIn: false when accessToken is missing', async () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        subscriptionType: 'pro',
      },
    });
    const result = await runProgram(parseOAuthPayload(raw));
    expect(result.loggedIn).toBe(false);
    expect(result.subscriptionType).toBeNull();
  });

  it('detects expired tokens', async () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-xxx',
        subscriptionType: 'team',
        expiresAt: Date.now() - 60_000, // expired 1 minute ago
      },
    });
    const result = await runProgram(parseOAuthPayload(raw));
    expect(result.loggedIn).toBe(true); // still logged in — auto-refresh
    expect(result.expired).toBe(true);
    expect(result.subscriptionType).toBe('team');
  });

  it('handles missing claudeAiOauth gracefully', async () => {
    const raw = JSON.stringify({ someOtherKey: 'value' });
    const result = await runProgram(parseOAuthPayload(raw));
    expect(result.loggedIn).toBe(false);
    expect(result.expired).toBe(false);
    expect(result.subscriptionType).toBeNull();
    expect(result.expiresAt).toBeNull();
  });

  it('handles non-string subscriptionType', async () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-xxx',
        subscriptionType: 42,
        expiresAt: 'not-a-number',
      },
    });
    const result = await runProgram(parseOAuthPayload(raw));
    expect(result.loggedIn).toBe(true);
    expect(result.subscriptionType).toBeNull();
    expect(result.expiresAt).toBeNull();
  });

  it('fails with ClaudeCredentialParseError on malformed JSON', async () => {
    const err = await runProgramFail(parseOAuthPayload('not json'));
    expect(err).toBeInstanceOf(ClaudeCredentialParseError);
    expect((err as ClaudeCredentialParseError)._tag).toBe('ClaudeCredentialParseError');
  });

  it('handles empty object', async () => {
    const result = await runProgram(parseOAuthPayload('{}'));
    expect(result.loggedIn).toBe(false);
  });
});

/**
 * The module reads ~/.claude.json via os.homedir(), which on POSIX honors
 * $HOME — so pointing $HOME at a temp dir fully sandboxes these tests.
 */
describe('readClaudeSignInIdentity / readClaudeAccountEmail', () => {
  let home: string;
  let prevHome: string | undefined;

  function writeClaudeJson(content: unknown): void {
    writeFileSync(join(home, '.claude.json'), JSON.stringify(content), 'utf-8');
  }

  beforeEach(() => {
    prevHome = process.env['HOME'];
    home = mkdtempSync(join(tmpdir(), 'claude-auth-home-'));
    mkdirSync(home, { recursive: true });
    process.env['HOME'] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns both accountUuid and organizationUuid when present (ac1)', async () => {
    writeClaudeJson({ oauthAccount: { accountUuid: 'acct-123', organizationUuid: 'org-456' } });
    expect(await readClaudeSignInIdentity()).toEqual({ accountUuid: 'acct-123', organizationUuid: 'org-456' });
  });

  it('returns null when oauthAccount.accountUuid is missing (ac2)', async () => {
    writeClaudeJson({ oauthAccount: { emailAddress: 'a@example.com' } });
    expect(await readClaudeSignInIdentity()).toBeNull();
  });

  it('returns null when ~/.claude.json does not exist (ac2)', async () => {
    expect(await readClaudeSignInIdentity()).toBeNull();
  });

  it('parses the file once across both readers at an unchanged mtime (ac3)', async () => {
    writeClaudeJson({
      oauthAccount: { accountUuid: 'acct-789', organizationUuid: null, emailAddress: 'shared@example.com' },
    });
    const fsPromises = await import('fs/promises');
    const readFileSpy = vi.spyOn(fsPromises, 'readFile');

    const identity1 = await readClaudeSignInIdentity();
    const email1 = await readClaudeAccountEmail();
    const identity2 = await readClaudeSignInIdentity();
    const email2 = await readClaudeAccountEmail();

    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(identity1).toEqual({ accountUuid: 'acct-789', organizationUuid: null });
    expect(identity2).toEqual(identity1);
    expect(email1).toBe('shared@example.com');
    expect(email2).toBe('shared@example.com');

    readFileSpy.mockRestore();
  });
});
