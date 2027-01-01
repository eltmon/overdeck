/**
 * A person says which account they have (PAN-8316), or that they want another one (`account` null).
 *
 * The order matters: first every refusal, then the conversation goes back to the question, so that no
 * start begins meanwhile, then the default model, then the program of the conversation, then the start
 * driver. After a write that failed the question is still there, and the same button works again.
 */
import type { StartAccount } from '@overdeck/contracts';

import { checkCodingAgents } from '../coding-agent-readiness.js';
import { loadConfigSync } from '../config-yaml.js';
import { writeDefaultConversationModel } from '../conversation-default-write.js';
import { setSetting } from './control-settings.js';
import { getConversationByName } from './conversations.js';
import { changeStartAccount, startAccountChangeRefusal, wakeKeptStart, type AccountChangeRefusal, type StartProgram } from './kept-start.js';
import { ACCOUNT_PROGRAMS, offeredAccounts, START_ACCOUNT_SETTING, startProgramFor, type InstallTargets } from './start-account.js';
import { setStartWait } from './start-wait-registry.js';

export type StartAccountChoiceResult =
  | { readonly kind: 'done'; readonly model: string }
  | { readonly kind: 'refused'; readonly code: 'no-conversation' | 'not-offered' | 'already-started' | 'being-sent' | 'default-set' };

export interface StartAccountChoiceInput {
  readonly account: StartAccount | null;
  /** The conversation whose message waits. Without one only the default changes. */
  readonly conversation?: string | undefined;
  /** Overdeck chose the only account, not the person: a default model that is there by now stays (PAN-8322). */
  readonly automatic?: boolean | undefined;
  readonly targets: InstallTargets;
}

const refused = (code: Extract<StartAccountChoiceResult, { kind: 'refused' }>['code']): StartAccountChoiceResult => ({ kind: 'refused', code });
const refusedChange = (reason: AccountChangeRefusal): StartAccountChoiceResult =>
  refused(reason === 'not-waiting' ? 'already-started' : reason);

/** The programs are looked for only when Overdeck could not install this one. */
async function isOffered(account: StartAccount, targets: InstallTargets): Promise<boolean> {
  if (offeredAccounts([], targets).includes(account)) return true;
  const { agents } = await checkCodingAgents({ only: [ACCOUNT_PROGRAMS[account].harness] });
  return offeredAccounts(agents, targets).includes(account);
}

/** Null: done. */
function moveConversation(name: string, program: StartProgram | null): StartAccountChoiceResult | null {
  const change = changeStartAccount(name, program);
  if (change !== 'changed') return refusedChange(change);
  setStartWait(name, null);
  // Like Try again: an install that failed or waits starts again now.
  wakeKeptStart(name, { retry: true, otherProgram: true });
  return null;
}

export async function chooseStartAccount({ account, conversation, automatic, targets }: StartAccountChoiceInput): Promise<StartAccountChoiceResult> {
  if (conversation !== undefined && !getConversationByName(conversation)) return refused('no-conversation');
  const refusal = conversation === undefined ? null : startAccountChangeRefusal(conversation);
  if (refusal) return refusedChange(refusal);

  const { config } = loadConfigSync();
  if (account === null) {
    return (conversation === undefined ? null : moveConversation(conversation, null))
      ?? { kind: 'done', model: config.defaultConversationModel ?? '' };
  }
  if (!await isOffered(account, targets)) return refused('not-offered');
  if (conversation !== undefined) {
    const held = changeStartAccount(conversation, null);
    if (held !== 'changed') return refusedChange(held);
  }

  const conv = conversation === undefined ? null : getConversationByName(conversation);
  const program = startProgramFor(account, { effort: conv?.effort ?? null, issueId: conv?.issueId ?? null }, config);
  const written = await writeDefaultConversationModel(program.model, ACCOUNT_PROGRAMS[account].provider, { onlyIfUnset: automatic });
  if (!written) return refused('default-set');
  setSetting(START_ACCOUNT_SETTING, account);
  return (conversation === undefined ? null : moveConversation(conversation, program)) ?? { kind: 'done', model: program.model };
}
