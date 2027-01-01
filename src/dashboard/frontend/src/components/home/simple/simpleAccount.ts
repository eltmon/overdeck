/**
 * The account that the first screens speak of. The server decides which one counts (`startAccount` of the
 * report, PAN-8316), with the same rule as for a message that waits.
 */
import type { StartAccount } from '@overdeck/contracts';
import type { CodingAgentStatus, GetSetUpReport } from '../setUpReport';

/** What people call them. */
export const ACCOUNT_NAMES: Record<StartAccount, string> = { claude: 'Claude', chatgpt: 'ChatGPT', google: 'Google' };

/** The program of each account, by `prerequisiteId`. */
const PROGRAMS: Record<StartAccount, string> = { claude: 'claude', chatgpt: 'codex', google: 'agy' };

/** The program that the first message goes to: the one of the account, else the one of the default model. */
export function firstProgram(report: GetSetUpReport | undefined): CodingAgentStatus | undefined {
  const codingAgents = report?.codingAgents;
  const account = report?.startAccount?.account;
  const harness = codingAgents?.defaultHarness ?? 'claude-code';
  return codingAgents?.agents.find((agent) => (account ? agent.prerequisiteId === PROGRAMS[account] : agent.harness === harness));
}

/** `asks`: no account was chosen, and nobody is signed in with one. */
export function accountState(report: GetSetUpReport | undefined): { program: CodingAgentStatus | undefined; signedIn: boolean; asks: boolean } {
  const program = firstProgram(report);
  return { program, signedIn: report?.startAccount?.signedIn === true || program?.signIn === 'ok', asks: report?.startAccount?.asks === true };
}

export function signInLabel(program: CodingAgentStatus | undefined): string {
  const account = (Object.keys(PROGRAMS) as StartAccount[]).find((key) => PROGRAMS[key] === program?.prerequisiteId);
  return account ? `Sign in to ${ACCOUNT_NAMES[account]}` : 'Sign in';
}

/** "Claude, ChatGPT or Google" */
const oneOf = (accounts: readonly StartAccount[]): string => {
  const names = accounts.map((account) => ACCOUNT_NAMES[account]);
  return [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' or ');
};

/** Empty when nothing is known, and for a program that needs none of the three accounts. */
export function accountLine(report: GetSetUpReport | undefined): string {
  const start = report?.startAccount;
  if (!start) return '';
  if (start.asks) return `You need a ${oneOf(start.offered)} account. We ask for it next.`;
  if (!start.account) return '';
  const name = ACCOUNT_NAMES[start.account];
  return start.signedIn ? `You are signed in with ${name}.` : `You need a ${name} account. We ask for it next.`;
}
