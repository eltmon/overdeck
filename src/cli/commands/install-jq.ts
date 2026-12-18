import { ensureJqInstalled, formatJqInstallOutcome, jqUsable, type JqInstallOutcome } from '../../lib/prereqs/jq.js';

/** The subset of `ora`'s spinner this step needs, so it stays testable without importing `ora`. */
export interface JqStepSpinner {
  start(text: string): unknown;
  succeed(text: string): unknown;
  info(text: string): unknown;
  warn(text: string): unknown;
}

export const HOOKS_SKIPPED_NO_JQ = 'Skipped the Claude Code hooks: they need jq';

/** PAN-6656: installs jq, then registers the Claude Code hooks only when jq is usable. Never throws, never exits. */
export async function runJqAndHooksStep(deps: {
  spinner: JqStepSpinner;
  setupHooks: () => Promise<void>;
  ensure?: () => Promise<JqInstallOutcome>;
}): Promise<JqInstallOutcome> {
  deps.spinner.start('Checking jq...');
  const outcome = await (deps.ensure ?? ensureJqInstalled)();
  const { level, text } = formatJqInstallOutcome(outcome);
  deps.spinner[level](text);
  if (jqUsable(outcome)) await deps.setupHooks();
  else deps.spinner.warn(`${HOOKS_SKIPPED_NO_JQ}${outcome.fix ? ` — ${outcome.fix}` : ''}`);
  return outcome;
}
