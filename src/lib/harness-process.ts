/**
 * Whether a process runs inside an agent's harness (PAN-7670). Imports nothing.
 *
 * An agent may clear `OVERDECK_AGENT_ID` for its own tests and then run
 * `pan tell`. Without this check that message counts as the operator's.
 *
 * Ask this only in a CLI process. A dashboard that an agent restarted inherits
 * the same variables, and a person still types into its composer.
 */

/** The sender name of a message from an agent that did not say which one it is. */
export const UNNAMED_AGENT = 'Another agent';

/** Claude Code sets the first one; Overdeck's launchers export the other two. */
const HARNESS_VARIABLES = ['CLAUDECODE', 'OVERDECK_LAUNCH_ID', 'OVERDECK_SESSION_TYPE'] as const;

export function isInsideHarness(env: NodeJS.ProcessEnv): boolean {
  return HARNESS_VARIABLES.some((name) => Boolean(env[name]));
}
