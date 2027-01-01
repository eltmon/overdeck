/** PAN-8316: the line under the box, from the account that the server says counts. */
import { describe, expect, it } from 'vitest';
import type { StartAccountReport } from '@overdeck/contracts';
import type { GetSetUpReport } from '../../setUpReport';
import { accountLine, firstProgram, signInLabel } from '../simpleAccount';

const report = (startAccount: Partial<StartAccountReport> | null | undefined, defaultHarness: string | null = null) => ({
  checks: [], startAccount,
  codingAgents: { defaultHarness, agents: [['claude-code', 'claude'], ['codex', 'codex'], ['antigravity', 'agy'], ['pi', 'pi']].map(([harness, prerequisiteId]) => ({ harness, prerequisiteId })) },
}) as unknown as GetSetUpReport;
const asks = (...offered: StartAccountReport['offered'][number][]) => ({ account: null, signedIn: false, asks: true, offered });

describe('accountLine', () => {
  it.each<[string, Partial<StartAccountReport>]>([
    ['You need a Claude, ChatGPT or Google account. We ask for it next.', asks('claude', 'chatgpt', 'google')],
    ['You need a Claude or Google account. We ask for it next.', asks('claude', 'google')],
    ['You need a Google account. We ask for it next.', asks('google')],
    ['You are signed in with Claude.', { account: 'claude', signedIn: true }],
    ['You are signed in with ChatGPT.', { account: 'chatgpt', signedIn: true }],
    ['You are signed in with Google.', { account: 'google', signedIn: true }],
    ['You need a ChatGPT account. We ask for it next.', { account: 'chatgpt', signedIn: false }],
    ['', { account: null, signedIn: false, asks: false }],
  ])('%j', (line, startAccount) => {
    expect(accountLine(report(startAccount))).toBe(line);
  });

  it('claims nothing that the server did not say', () => {
    for (const unknown of [undefined, report(null), report(undefined)]) expect(accountLine(unknown)).toBe('');
  });
});

describe('the program behind the account', () => {
  it.each([['claude', 'Sign in to Claude'], ['chatgpt', 'Sign in to ChatGPT'], ['google', 'Sign in to Google']] as const)('of %s', (account, label) => {
    expect(signInLabel(firstProgram(report({ account, signedIn: false }, 'pi')))).toBe(label);
  });

  it('is the one of the default model without an account', () => {
    expect(firstProgram(report(null, 'pi'))?.prerequisiteId).toBe('pi');
    expect(firstProgram(report(undefined))?.prerequisiteId).toBe('claude');
    expect(signInLabel(firstProgram(report(null, 'pi')))).toBe('Sign in');
  });
});
