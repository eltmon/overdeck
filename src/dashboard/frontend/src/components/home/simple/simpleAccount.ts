/** The account that the first screens speak of (PAN-8315). */
import type { CodingAgentStatus, GetSetUpReport } from '../setUpReport';

/** The account behind each program, by `prerequisiteId`. */
const ACCOUNTS: Partial<Record<string, string>> = { claude: 'Claude', codex: 'ChatGPT', agy: 'Google' };

/** The program that the first message goes to: the one of the default model, else Claude Code. */
export function firstProgram(report: GetSetUpReport | undefined): CodingAgentStatus | undefined {
  const codingAgents = report?.codingAgents;
  const harness = codingAgents?.defaultHarness ?? 'claude-code';
  return codingAgents?.agents.find((agent) => agent.harness === harness);
}

export function accountLine(report: GetSetUpReport | undefined): string {
  const program = firstProgram(report);
  if (program?.signIn !== 'ok') return 'You need a Claude, ChatGPT or Google account. We ask for it next.';
  const account = ACCOUNTS[program.prerequisiteId];
  return account ? `You are signed in with ${account}.` : 'You are signed in.';
}
