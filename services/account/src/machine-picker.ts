/**
 * The machine picker for a bot sign-in that names no machine (PAN-5800). device-flow.ts renders it as the
 * GitHub callback's response for a pick grant and again for POST /activate/machine. No JavaScript, every value escaped.
 */
import type { DirectoryMachine } from './directory-view.ts';
import { escapeHtml, layout } from './pages.ts';

export const PICK_MACHINE_PROMPT = 'Choose the machine this bot connects to. That machine still has to approve the bot.';
export const NO_MACHINES_MESSAGE =
  'Your overdeck.ai account has no machines yet. Sign in to overdeck.ai in Overdeck on the machine the bot should use, then press Check again.';
export const MACHINES_UNAVAILABLE_MESSAGE = 'overdeck.ai could not read your machines just now. Press Check again.';
export const MACHINE_NOT_IN_ACCOUNT_MESSAGE = 'That machine is no longer on your account. Choose another one.';

export interface MachinePickerInput {
  /** HTML the caller already escaped: who asks, the claims notice, where from, what the token can do, the warning. */
  summaryHtml: string;
  /** Directory order (oldest first); null when the directory could not be read. */
  machines: readonly DirectoryMachine[] | null;
  /** The plaintext pick token (64 lowercase hex). */
  pickToken: string;
  /** Shown above the list in the warning style; null for none. */
  error: string | null;
}

function pickTokenField(pickToken: string): string {
  return `<input type="hidden" name="pick_token" value="${escapeHtml(pickToken)}">`;
}

function checkAgainForm(pickToken: string): string {
  return `<form method="post" action="/activate/machine">${pickTokenField(pickToken)}<button type="submit">Check again</button></form>`;
}

function machineRow(machine: DirectoryMachine, checked: boolean): string {
  const state = machine.online ? 'online' : 'offline';
  return `    <p><label><input type="radio" name="environment_id" value="${escapeHtml(machine.environmentId)}" required${checked ? ' checked' : ''}> ${escapeHtml(machine.label)} <span class="muted">(${state})</span></label></p>`;
}

export function machinePickerPage(input: MachinePickerInput): string {
  const parts = [`<h1>Choose a machine</h1>`, input.summaryHtml, `<p>${escapeHtml(PICK_MACHINE_PROMPT)}</p>`];
  if (input.error !== null) parts.push(`<p class="warn">${escapeHtml(input.error)}</p>`);
  const { machines } = input;
  if (machines === null) {
    if (input.error !== MACHINES_UNAVAILABLE_MESSAGE) parts.push(`<p class="warn">${escapeHtml(MACHINES_UNAVAILABLE_MESSAGE)}</p>`);
    parts.push(checkAgainForm(input.pickToken));
  } else if (machines.length === 0) {
    parts.push(`<p>${escapeHtml(NO_MACHINES_MESSAGE)}</p>`, checkAgainForm(input.pickToken));
  } else {
    const single = machines.length === 1;
    parts.push(`<form method="post" action="/activate/machine">
  ${pickTokenField(input.pickToken)}
  <fieldset>
    <legend>Machine</legend>
${machines.map((m) => machineRow(m, single)).join('\n')}
  </fieldset>
  <button type="submit">Connect</button>
</form>`);
  }
  return layout('Choose a machine', parts.join('\n'));
}
