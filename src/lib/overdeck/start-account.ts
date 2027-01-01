/**
 * Which account a message of a new person goes to (PAN-8316): Claude, ChatGPT or Google.
 *
 * Everything here is pure, except `readChosenAccount`. The start driver decides with it for a kept
 * message, and `GET /api/prerequisites` for the message that would be sent next, so both always agree.
 */
import { isStartAccount, START_ACCOUNTS, type StartAccount, type StartAccountReport } from '@overdeck/contracts';

import { resolveDefaultCodingAgent, type CodingAgentsReport, type CodingAgentStatus } from '../coding-agent-readiness.js';
import { loadConfigSync } from '../config-yaml.js';
import { DEFAULT_CONFIG } from '../config-yaml/defaults.js';
import type { NormalizedConfig } from '../config-yaml/schema.js';
import { getProviderForModel, PROVIDERS, type ProviderName } from '../providers.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { SetupInstallStatus, SetupInstallTarget } from '../setup-installer.js';
import { getSetting } from './control-settings.js';
import { resolveConversationEffort } from './conversation-effort.js';
import type { LegacyConversation } from './conversations.js';
import type { StartProgram } from './kept-start.js';

/** `app_settings` key of the account that a person chose. */
export const START_ACCOUNT_SETTING = 'start.account';

interface AccountProgram {
  readonly harness: RuntimeName;
  readonly provider: ProviderName;
  readonly target: SetupInstallTarget;
}

export const ACCOUNT_PROGRAMS: Readonly<Record<StartAccount, AccountProgram>> = {
  claude: { harness: 'claude-code', provider: 'anthropic', target: 'claude' },
  chatgpt: { harness: 'codex', provider: 'openai', target: 'codex' },
  google: { harness: 'antigravity', provider: 'google', target: 'agy' },
};

/** The programs of the three accounts, for `checkCodingAgents`. */
export const ACCOUNT_HARNESSES: readonly RuntimeName[] = START_ACCOUNTS.map((account) => ACCOUNT_PROGRAMS[account].harness);

/** `unclear`: the program is installed, and its sign-in cannot be checked. */
export type AccountFact = 'signed-in' | 'signed-out' | 'unclear';
export type AccountFacts = Readonly<Record<StartAccount, AccountFact>>;
export type InstallTargets = Readonly<Record<SetupInstallTarget, Pick<SetupInstallStatus, 'block'>>>;

export type StartAccountDecision =
  /** The message goes where its conversation already points. */
  | { readonly kind: 'keep' }
  | { readonly kind: 'use'; readonly account: StartAccount }
  | { readonly kind: 'ask' };

type DefaultModelConfig = Pick<NormalizedConfig, 'defaultConversationModel' | 'providerHarnesses'>;

/** Null: the program, or the provider of its model, is none of the three. Claude Code can run a Kimi model. */
export function accountOfProgram(harness: RuntimeName | null, model: string | null): StartAccount | null {
  const program = harness ?? 'claude-code';
  return START_ACCOUNTS.find((account) => {
    const entry = ACCOUNT_PROGRAMS[account];
    return entry.harness === program && (model === null || getProviderForModel(model).name === entry.provider);
  }) ?? null;
}

const programStatus = (agents: readonly CodingAgentStatus[], account: StartAccount): CodingAgentStatus | undefined =>
  agents.find(({ harness }) => harness === ACCOUNT_PROGRAMS[account].harness);

export function accountFacts(agents: readonly CodingAgentStatus[]): AccountFacts {
  const fact = (account: StartAccount): AccountFact => {
    const status = programStatus(agents, account);
    if (!status?.installed) return 'signed-out';
    if (status.signIn === 'unchecked') return 'unclear';
    return status.signIn === 'ok' ? 'signed-in' : 'signed-out';
  };
  return { claude: fact('claude'), chatgpt: fact('chatgpt'), google: fact('google') };
}

export function offeredAccounts(agents: readonly CodingAgentStatus[], targets: InstallTargets): StartAccount[] {
  return START_ACCOUNTS.filter((account) =>
    programStatus(agents, account)?.installed === true || targets[ACCOUNT_PROGRAMS[account].target].block === null);
}

/** PRD PAN-8316, D-3. The first rule that matches wins. */
export function decideStartAccount(input: {
  readonly rowAccount: StartAccount | null;
  readonly chosen: StartAccount | null;
  readonly facts: AccountFacts;
  readonly offered: readonly StartAccount[];
}): StartAccountDecision {
  const { rowAccount, chosen, facts, offered } = input;
  if (chosen) return chosen === rowAccount ? { kind: 'keep' } : { kind: 'use', account: chosen };
  if (!rowAccount || facts[rowAccount] !== 'signed-out') return { kind: 'keep' };
  const signedIn = START_ACCOUNTS.find((account) => facts[account] === 'signed-in');
  if (signedIn) return { kind: 'use', account: signedIn };
  return offered.length === 0 ? { kind: 'keep' } : { kind: 'ask' };
}

/** The decision for a message on the default model, as the pages need it. */
export function startAccountReport(input: {
  readonly codingAgents: Pick<CodingAgentsReport, 'agents' | 'defaultHarness' | 'defaultModel'>;
  readonly targets: InstallTargets;
  readonly chosen: StartAccount | null;
  /** A person, or an earlier choice, wrote a default model into the settings. */
  readonly defaultModelSet: boolean;
}): StartAccountReport {
  const { agents, defaultHarness, defaultModel } = input.codingAgents;
  const facts = accountFacts(agents);
  const offered = offeredAccounts(agents, input.targets);
  const rowAccount = accountOfProgram(defaultHarness, defaultModel);
  const decision = decideStartAccount({ rowAccount, chosen: input.chosen, facts, offered });
  if (decision.kind === 'ask') return { account: null, signedIn: false, asks: true, offered };
  const account = decision.kind === 'use' ? decision.account : rowAccount;
  // `unclear` counts as signed in here: that account may be the one of the built-in model.
  const only = START_ACCOUNTS.filter((candidate) => facts[candidate] !== 'signed-out').length === 1;
  const becomesDefault = decision.kind === 'use' && only && !input.chosen && !input.defaultModelSet;
  return {
    account,
    signedIn: account !== null && facts[account] === 'signed-in',
    asks: false,
    offered,
    ...(becomesDefault ? { becomesDefault: decision.account } : {}),
  };
}

/** The program and the model for an account. The current default model stays when it is of that account. */
export function programForAccount(account: StartAccount, config: DefaultModelConfig): { harness: RuntimeName; model: string } {
  const { harness, provider } = ACCOUNT_PROGRAMS[account];
  const { defaultModel, defaultProvider } = resolveDefaultCodingAgent(config);
  const model = defaultModel !== null && defaultProvider === provider
    ? defaultModel
    : PROVIDERS[provider].tierModels?.sonnet ?? DEFAULT_CONFIG.defaultConversationModel;
  if (!model) throw new Error(`No model is known for the provider ${provider}`);
  return { harness, model };
}

/** Null: nobody chose, or the default model has been changed to another provider since. */
export function readChosenAccount(config: DefaultModelConfig = loadConfigSync().config): StartAccount | null {
  const stored = getSetting(START_ACCOUNT_SETTING);
  if (!isStartAccount(stored)) return null;
  return resolveDefaultCodingAgent(config).defaultProvider === ACCOUNT_PROGRAMS[stored].provider ? stored : null;
}

/** What the row of a waiting conversation gets for an account. Its effort fits the new model and program. */
export function startProgramFor(
  account: StartAccount,
  conv: Pick<LegacyConversation, 'effort' | 'issueId'>,
  config: DefaultModelConfig = loadConfigSync().config,
): StartProgram {
  const program = programForAccount(account, config);
  const effort = conv.effort && resolveConversationEffort({ ...program, effort: conv.effort, issueId: conv.issueId ?? undefined });
  return { ...program, effort: effort || null };
}
