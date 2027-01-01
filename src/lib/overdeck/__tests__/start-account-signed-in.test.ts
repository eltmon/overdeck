/** PAN-8316: the account question and the launch agree on who is signed in to Claude, also with a lapsed token. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'pan-8316-lapsed-'));
vi.stubEnv('HOME', home);
vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(name, undefined);
const says = vi.hoisted(() => ({ loggedIn: true }));
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-binary.js')>()),
  resolveHarnessBinary: async () => '/bin/claude',
}));
vi.mock('../../claude-code/sign-in-status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../claude-code/sign-in-status.js')>()),
  readClaudeStatus: async () => JSON.stringify(says),
}));

const { checkCodingAgents } = await import('../../coding-agent-readiness.js');
const { ACCOUNT_HARNESSES, accountFacts, decideStartAccount } = await import('../start-account.js');
const { hostStartReadinessDeps } = await import('../start-readiness.js');

const jwt = ['{}', JSON.stringify({ exp: 4_102_444_800 }), ''].map((part) => Buffer.from(part).toString('base64url')).join('.');
const CHATGPT = JSON.stringify({ tokens: { access_token: jwt } });

async function decide(codexAuth: string | null) {
  const { agents } = await checkCodingAgents({ force: true, only: ACCOUNT_HARNESSES }, {
    isInstalled: async () => true, readCodexAuth: async () => codexAuth, readAntigravityAuth: async () => ({ ready: false, method: null }),
  });
  return decideStartAccount({ rowAccount: 'claude', chosen: null, facts: accountFacts(agents), offered: ['claude', 'chatgpt', 'google'] });
}
const launchGap = () => hostStartReadinessDeps({} as never).signInGap('claude-code', null, { cwd: home });

beforeAll(() => {
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'none', refreshToken: 'none', expiresAt: Date.now() - 3_600_000, subscriptionType: 'pro' },
  }));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it.each([['alone', null], ['beside ChatGPT', CHATGPT]])('a lapsed token that Claude Code renews keeps the message, %s', async (_case, codexAuth) => {
  expect(await launchGap()).toBeNull();
  expect(await decide(codexAuth)).toEqual({ kind: 'keep' });
});

it('a token that Claude Code no longer takes does not count', async () => {
  says.loggedIn = false;
  expect(await launchGap()).toEqual({ kind: 'sign-in' });
  expect(await decide(null)).toEqual({ kind: 'ask' });
  expect(await decide(CHATGPT)).toEqual({ kind: 'use', account: 'chatgpt' });
});

it('a ChatGPT file that nobody can read holds nothing, as at the launch', async () => {
  const { agents } = await checkCodingAgents({ only: ['codex'] }, { isInstalled: async () => true, readCodexAuth: async () => '{' });
  expect(accountFacts(agents).chatgpt).toBe('unclear');
});
