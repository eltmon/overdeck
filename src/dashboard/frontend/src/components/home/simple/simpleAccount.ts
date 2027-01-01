/** The account that the first screens speak of (PAN-8315). */
import type { StartAccount } from '@overdeck/contracts';
import type { CodingAgentStatus, GetSetUpReport } from '../setUpReport';

/** What people call them. */
export const ACCOUNT_NAMES: Record<StartAccount, string> = { claude: 'Claude', chatgpt: 'ChatGPT', google: 'Google' };

/** The account behind each program, by `prerequisiteId`. */
const ACCOUNTS: Partial<Record<string, string>> = { claude: 'Claude', codex: 'ChatGPT', agy: 'Google' };

/** The program that the first message goes to: the one of the default model, else Claude Code. */
export function firstProgram(report: GetSetUpReport | undefined): CodingAgentStatus | undefined {
  const codingAgents = report?.codingAgents;
  const harness = codingAgents?.defaultHarness ?? 'claude-code';
  return codingAgents?.agents.find((agent) => agent.harness === harness);
}

const accountOf = (program: CodingAgentStatus | undefined) => (program ? ACCOUNTS[program.prerequisiteId] : 'Claude');

/** It names the one account that the first message needs. The choice between accounts comes with PAN-8316. */
export function signInLabel(program: CodingAgentStatus | undefined): string {
  const account = accountOf(program);
  return account ? `Sign in to ${account}` : 'Sign in';
}

export function accountLine(report: GetSetUpReport | undefined): string {
  const program = firstProgram(report);
  const account = accountOf(program);
  if (program?.signIn !== 'ok') return `You need ${account ? `a ${account}` : 'an'} account. We ask for it next.`;
  return account ? `You are signed in with ${account}.` : 'You are signed in.';
}
