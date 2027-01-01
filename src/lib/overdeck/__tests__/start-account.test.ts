/** PAN-8316 WI-1: which account a message goes to, and the program and model behind it. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StartAccount } from '@overdeck/contracts';

import type { CodingAgentSignIn, CodingAgentStatus } from '../../coding-agent-readiness.js';
import { DEFAULT_CONFIG } from '../../config-yaml/defaults.js';
import { PROVIDERS } from '../../providers.js';
import { SETUP_INSTALL_TARGETS, type SetupInstallTarget } from '../../setup-installer.js';
import { setSetting } from '../control-settings.js';
import { closeOverdeckDatabase } from '../infra.js';
import {
  ACCOUNT_PROGRAMS,
  accountFacts,
  accountOfProgram,
  decideStartAccount,
  offeredAccounts,
  programForAccount,
  readChosenAccount,
  START_ACCOUNT_SETTING,
  startAccountReport,
  type AccountFacts,
  type InstallTargets,
} from '../start-account.js';
import { useTestHome } from './kept-start-harness.js';

const ALL: StartAccount[] = ['claude', 'chatgpt', 'google'];
const SIGNED_OUT: AccountFacts = { claude: 'signed-out', chatgpt: 'signed-out', google: 'signed-out' };
const config = (model: string) => ({ defaultConversationModel: model, providerHarnesses: {} }) as Parameters<typeof programForAccount>[1];

/** An agent that is installed with this sign-in; `null`: not installed. */
function agent(account: StartAccount, signIn: CodingAgentSignIn | null): CodingAgentStatus {
  const { harness, target } = ACCOUNT_PROGRAMS[account];
  return {
    harness, label: harness, shortLabel: harness, prerequisiteId: target, installed: signIn !== null,
    signIn: signIn ?? 'unchecked', signInDetail: null, signInCommands: [], signInHint: null, ready: signIn === 'ok',
  };
}

function targets(...blocked: SetupInstallTarget[]): InstallTargets {
  return Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) =>
    [target, { block: blocked.includes(target) ? 'unsupported-platform' : null }])) as InstallTargets;
}

describe('decideStartAccount (PRD D-3)', () => {
  const decide = (input: Partial<Parameters<typeof decideStartAccount>[0]>) =>
    decideStartAccount({ rowAccount: 'claude', chosen: null, facts: SIGNED_OUT, offered: ALL, ...input });

  it('1: uses the stored choice, also when another account is signed in', () => {
    expect(decide({ chosen: 'google', facts: { ...SIGNED_OUT, claude: 'signed-in' } })).toEqual({ kind: 'use', account: 'google' });
    expect(decide({ chosen: 'claude' })).toEqual({ kind: 'keep' });
  });

  it('2: leaves a program alone that is none of the three', () => {
    expect(decide({ rowAccount: null, facts: { ...SIGNED_OUT, chatgpt: 'signed-in' } })).toEqual({ kind: 'keep' });
  });

  it('3: goes on when the account of the row is signed in, or cannot be checked', () => {
    for (const rowAccount of ALL) {
      for (const fact of ['signed-in', 'unclear'] as const) {
        expect(decide({ rowAccount, facts: { ...SIGNED_OUT, [rowAccount]: fact } })).toEqual({ kind: 'keep' });
      }
    }
  });

  it('4: uses another account that is signed in, but not one that cannot be checked', () => {
    expect(decide({ facts: { ...SIGNED_OUT, google: 'signed-in' } })).toEqual({ kind: 'use', account: 'google' });
    expect(decide({ facts: { ...SIGNED_OUT, google: 'unclear' } })).toEqual({ kind: 'ask' });
  });

  it('5: goes on when no account can be offered', () => {
    expect(decide({ offered: [] })).toEqual({ kind: 'keep' });
  });

  it('6: asks otherwise', () => {
    expect(decide({})).toEqual({ kind: 'ask' });
  });
});

describe('the program behind an account (PRD D-4)', () => {
  it('names the account of a program only for a model of its own provider', () => {
    expect(accountOfProgram(null, null)).toBe('claude');
    expect(accountOfProgram('claude-code', DEFAULT_CONFIG.defaultConversationModel!)).toBe('claude');
    expect(accountOfProgram('codex', PROVIDERS.openai.tierModels!.opus)).toBe('chatgpt');
    expect(accountOfProgram('antigravity', PROVIDERS.google.tierModels!.opus)).toBe('google');
    expect(accountOfProgram('claude-code', PROVIDERS.kimi.tierModels!.opus)).toBeNull();
    expect(accountOfProgram('pi', PROVIDERS.openai.tierModels!.opus)).toBeNull();
  });

  it('keeps a default model of the same provider', () => {
    const { opus } = PROVIDERS.openai.tierModels!;
    expect(programForAccount('chatgpt', config(opus))).toEqual({ harness: 'codex', model: opus });
    expect(programForAccount('claude', config('claude-opus-5-5'))).toEqual({ harness: 'claude-code', model: 'claude-opus-5-5' });
  });

  it('takes the middle model of the account when the default is of another provider', () => {
    expect(programForAccount('chatgpt', config('claude-opus-5-5'))).toEqual({ harness: 'codex', model: PROVIDERS.openai.tierModels!.sonnet });
    expect(programForAccount('google', config('claude-opus-5-5'))).toEqual({ harness: 'antigravity', model: PROVIDERS.google.tierModels!.sonnet });
    expect(programForAccount('claude', config(PROVIDERS.openai.tierModels!.opus)))
      .toEqual({ harness: 'claude-code', model: DEFAULT_CONFIG.defaultConversationModel });
  });
});

describe('what this machine can do', () => {
  it('calls only an installed program unclear', () => {
    expect(accountFacts([agent('claude', null), agent('chatgpt', 'unchecked'), agent('google', 'ok')]))
      .toEqual({ claude: 'signed-out', chatgpt: 'unclear', google: 'signed-in' });
    expect(accountFacts([agent('claude', 'missing')])).toEqual(SIGNED_OUT);
  });

  it('offers an account whose program is installed or installable', () => {
    const none = ALL.map((account) => agent(account, null));
    expect(offeredAccounts(none, targets())).toEqual(ALL);
    expect(offeredAccounts(none, targets('codex'))).toEqual(['claude', 'google']);
    expect(offeredAccounts([agent('claude', null), agent('chatgpt', 'missing'), agent('google', null)], targets('codex'))).toEqual(ALL);
  });
});

describe('startAccountReport', () => {
  const report = (agents: CodingAgentStatus[], more: { model?: string; harness?: CodingAgentStatus['harness']; chosen?: StartAccount; defaultModelSet?: boolean } = {}) =>
    startAccountReport({
      codingAgents: { agents, defaultHarness: more.harness ?? 'claude-code', defaultModel: more.model ?? 'claude-opus-5-5' },
      targets: targets(), chosen: more.chosen ?? null, defaultModelSet: more.defaultModelSet ?? true,
    });

  it('says what the next message does', () => {
    expect(report([])).toEqual({ account: null, signedIn: false, asks: true, offered: ALL });
    expect(report([agent('google', 'ok')])).toEqual({ account: 'google', signedIn: true, asks: false, offered: ALL });
    expect(report([], { chosen: 'claude' })).toEqual({ account: 'claude', signedIn: false, asks: false, offered: ALL });
    expect(report([], { harness: 'pi', model: PROVIDERS.kimi.tierModels!.opus })).toEqual({ account: null, signedIn: false, asks: false, offered: ALL });
  });

  it('names the only account that is signed in, when nobody chose a default model (PAN-8322)', () => {
    const becomes = (agents: CodingAgentStatus[], more: Parameters<typeof report>[1] = {}) => report(agents, { defaultModelSet: false, ...more }).becomesDefault;
    const chatgpt = agent('chatgpt', 'ok');
    expect(becomes([chatgpt])).toBe('chatgpt');
    expect(becomes([chatgpt, agent('claude', 'missing'), agent('google', 'missing')])).toBe('chatgpt');
    expect(becomes([agent('google', 'ok')])).toBe('google');
    // A model that somebody chose stays.
    expect(becomes([chatgpt], { defaultModelSet: true })).toBeUndefined();
    expect(becomes([chatgpt], { chosen: 'google' })).toBeUndefined();
    // Two accounts, one that nobody can check, the account of the model itself, a model of none of them.
    expect(becomes([chatgpt, agent('google', 'ok')])).toBeUndefined();
    expect(becomes([chatgpt, agent('google', 'unchecked')])).toBeUndefined();
    expect(becomes([chatgpt, agent('claude', 'unchecked')])).toBeUndefined();
    expect(becomes([agent('claude', 'ok')])).toBeUndefined();
    expect(becomes([chatgpt], { harness: 'pi', model: PROVIDERS.kimi.tierModels!.opus })).toBeUndefined();
    expect(becomes([])).toBeUndefined();
  });
});

describe('readChosenAccount', () => {
  let restore: () => void;
  beforeEach(() => {
    closeOverdeckDatabase();
    ({ restore } = useTestHome());
  });
  afterEach(() => {
    closeOverdeckDatabase();
    restore();
  });

  it('counts only while the default model is of that account', () => {
    expect(readChosenAccount(config('claude-opus-5-5'))).toBeNull();
    setSetting(START_ACCOUNT_SETTING, 'chatgpt');
    expect(readChosenAccount(config(PROVIDERS.openai.tierModels!.sonnet))).toBe('chatgpt');
    expect(readChosenAccount(config('claude-opus-5-5'))).toBeNull();
    setSetting(START_ACCOUNT_SETTING, 'something else');
    expect(readChosenAccount(config('claude-opus-5-5'))).toBeNull();
  });
});
