/**
 * PAN-4492: Herdr's `agent.prompt` types text and presses Enter in the same
 * breath, so a large paste that is still rendering into Claude Code's
 * composer can swallow the Enter — the message sits in the input box while
 * delivery reports it sent. This module pastes, waits for the paste to show
 * in the composer, settles, presses the submit keystroke itself, and watches
 * the composer afterward so the Enter's fate is actually known.
 *
 * Never presses a keystroke when a permission prompt or choice menu is on
 * screen, or the agent is `blocked` — an unverified Enter there answers a
 * question nobody asked (PAN-3212, PAN-4278). At most one resubmit per
 * delivery; a second miss is left for the caller to investigate rather than
 * risk stacking a duplicate by re-pasting.
 *
 * PAN-7006: a submit counts as confirmed only on positive evidence — the
 * composer was seen holding the payload and then seen without it, or Herdr
 * reports the agent `working` when it was not working before the Enter (a
 * mid-turn agent's `working` proves nothing). A composer that never showed the payload and
 * reads empty proves nothing, so it is `unconfirmed`, never `submitted`. The
 * resubmit is confirmed the same way; a payload still in the composer after it
 * is `unsubmitted`. The Enter is resent only when the composer provably holds
 * the payload, never blind on an unreadable screen. Every outcome logs one
 * `[herdr-submit]` line, so a lost Enter can be traced.
 */

import { screenComposerPayloadPresence, type ComposerPayloadPresence } from '../pane-composer.js';
import { paneHasBlockingChoiceMenu } from '../pane-choice-menu.js';
import { toWellFormedText } from '../well-formed-text.js';
import { herdrPaneReadText } from './herdr-pane-read.js';
import { sanitizePanePasteText } from './pane-paste-text.js';
import { STEER_HERDR_KEYS, type SubmitMode } from './steer-keys.js';

/**
 * PAN-4242: the refusal reason when the agent turned blocked, or a menu
 * appeared, AFTER the text was pasted. The text is in the composer, unsent.
 * `agent_blocked` stays the pre-paste refusal, which typed nothing.
 */
export const HERDR_BLOCKED_AFTER_PASTE = 'agent_blocked_after_paste';

/**
 * PAN-7006: the refusal reason when the text is in the composer and both the
 * submit and its one resubmit left it there. The text is unsent; pasting it
 * again would stack a duplicate, so the caller must not redeliver.
 */
export const HERDR_UNSUBMITTED = 'message_unsubmitted';

/** Structural, like steer-keys.ts: importing herdr-api here would close an import cycle through types.ts. */
export interface HerdrSubmitApi { call(method: string, params: Record<string, unknown>): Promise<unknown> }
export interface HerdrSubmitDeps { readonly sleep?: (ms: number) => Promise<void>; readonly now?: () => number }
export type HerdrSubmitOutcome =
  | 'submitted'
  | 'resubmitted'
  | 'held'
  | 'unconfirmed'
  | 'unsubmitted'
  | 'blocked'
  | 'menu-before-paste';

export const PASTE_VISIBLE_TIMEOUT_MS = 3_000;
export const SUBMIT_CONFIRM_MS = 2_000;
export const POLL_INTERVAL_MS = 50;
const SCREEN_LINES = 200;

/** The tmux formula (src/lib/tmux.ts sendKeys): 600 ms to 3 s, by line count and size. */
export function pasteSettleMs(text: string): number {
  return Math.max(600, Math.min(3000, text.split('\n').length * 15 + Math.floor(text.length / 1000) * 50));
}

/**
 * The `prompt` result for an outcome. PAN-4242: blocked after the paste leaves
 * the text unsent in the composer, unlike the pre-paste `agent_blocked`.
 * PAN-7006: so do `held` (a menu came up after Enter) and `unsubmitted` (two
 * Enters, text still there). Structural, so this module never imports types.ts.
 */
export function herdrSubmitPromptResult(
  outcome: HerdrSubmitOutcome,
  messageId: string,
): { readonly refused: true; readonly reason: string } | { readonly delivered: true; readonly messageId: string } {
  switch (outcome) {
    case 'blocked':
    case 'held':
      return { refused: true, reason: HERDR_BLOCKED_AFTER_PASTE };
    case 'unsubmitted':
      return { refused: true, reason: HERDR_UNSUBMITTED };
    case 'menu-before-paste':
      return { refused: true, reason: 'agent_blocked' };
    default:
      return { delivered: true, messageId };
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function pasteAndSubmitHerdrPane(
  api: HerdrSubmitApi,
  paneId: string,
  rawText: string,
  mode: SubmitMode = 'enter',
  deps: HerdrSubmitDeps = {},
): Promise<HerdrSubmitOutcome> {
  // PAN-6231: the pane receives the sanitized text, and the composer checks below compare against it.
  const text = sanitizePanePasteText(toWellFormedText(rawText));
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const keys = mode === 'steer' ? [...STEER_HERDR_KEYS] : ['enter'];
  const label = mode === 'steer' ? 'the steer chord' : 'Enter';

  const read = async (): Promise<string | null> => {
    try {
      const result = await api.call('pane.read', {
        pane_id: paneId, source: 'visible', lines: SCREEN_LINES, strip_ansi: true,
      });
      return herdrPaneReadText(result);
    } catch {
      return null;
    }
  };

  const agentStatus = async (): Promise<string | undefined> => {
    try {
      const result = await api.call('agent.get', { target: paneId }) as { agent?: { agent_status?: string } } | null;
      return result?.agent?.agent_status;
    } catch {
      return undefined;
    }
  };
  const blocked = async (): Promise<boolean> => (await agentStatus()) === 'blocked';

  let lastScreen = '';
  let seenPresent = false;

  const report = (outcome: HerdrSubmitOutcome, detail: string): HerdrSubmitOutcome => {
    const line = `[herdr-submit] ${paneId}: ${outcome} (${detail})`;
    if (outcome === 'submitted' || outcome === 'resubmitted') console.log(line);
    else console.warn(line);
    return outcome;
  };

  /**
   * Polls the composer after a keystroke. `cleared` means the payload was seen
   * and then gone: the only screen proof of a submit. Otherwise the last read.
   */
  const confirmCleared = async (): Promise<'cleared' | ComposerPayloadPresence> => {
    const confirmStart = now();
    let last: ComposerPayloadPresence = 'unproven';
    while (now() - confirmStart < SUBMIT_CONFIRM_MS) {
      await sleep(POLL_INTERVAL_MS);
      const screen = await read();
      if (screen !== null) lastScreen = screen;
      last = screen === null ? 'unproven' : screenComposerPayloadPresence(screen, text);
      if (last === 'present') seenPresent = true;
      if (last === 'absent' && seenPresent) return 'cleared';
    }
    return last;
  };

  // Step 0 (PAN-6224): a menu already on screen has focus, so a paste cannot reach
  // the composer and its Enter would answer the menu. Type nothing.
  const before = await read();
  if (before !== null && paneHasBlockingChoiceMenu(before)) return report('menu-before-paste', 'nothing typed');

  // Step 1: a throw here propagates — nothing was typed.
  await api.call('pane.send_text', { pane_id: paneId, text: `\x1b[200~${text}\x1b[201~` });

  // Step 2: poll until the paste shows in the composer, or the timeout passes.
  const start = now();
  for (;;) {
    const screen = await read();
    if (screen !== null) lastScreen = screen;
    if (screen !== null && screenComposerPayloadPresence(screen, text) === 'present') {
      seenPresent = true;
      break;
    }
    if (now() - start >= PASTE_VISIBLE_TIMEOUT_MS) break;
    await sleep(POLL_INTERVAL_MS);
  }
  const seenBeforeSubmit = seenPresent;
  const settleRemaining = pasteSettleMs(text) - (now() - start);
  if (settleRemaining > 0) await sleep(settleRemaining);

  // Step 3: a blocked agent or a visible menu withholds the keystroke, seen paste or not (PAN-5232).
  const statusBeforeSubmit = await agentStatus();
  // An unknown baseline (agent.get failed) proves nothing either way (CodeRabbit 5006852505).
  const startedWorking = async (): Promise<boolean> => statusBeforeSubmit !== undefined && statusBeforeSubmit !== 'working'
    && (await agentStatus()) === 'working';
  if (statusBeforeSubmit === 'blocked' || paneHasBlockingChoiceMenu(lastScreen)) {
    return report('blocked', `the agent is blocked or a menu is on screen; not pressing ${label} (PAN-4492)`);
  }

  // Step 4: press the submit keystroke.
  await api.call('pane.send_keys', { pane_id: paneId, keys: [...keys] });

  // Step 5: poll for the composer to clear after it was seen holding the payload.
  let after = await confirmCleared();
  if (after === 'cleared') return report('submitted', `composer cleared after ${label}; paste seen before it: ${seenBeforeSubmit}`);
  // An empty or unreadable composer is not proof; Herdr seeing the agent work is.
  if (after !== 'present' && await startedWorking()) {
    return report('submitted', `agent working; composer ${after}`);
  }

  // Step 6: resend only when the composer provably still holds the payload (PAN-7006).
  if (after !== 'present') {
    return report('unconfirmed', `composer ${after} after ${label}; paste seen: ${seenPresent}; not resending`);
  }
  if (await blocked() || paneHasBlockingChoiceMenu(lastScreen)) {
    return report('held', `still holds the message but a menu or permission prompt is showing; not resending ${label} (PAN-4492)`);
  }
  console.warn(
    `[herdr-submit] ${paneId}: message still in Claude Code's input box ${SUBMIT_CONFIRM_MS} ms after ${label}; resubmitting once (PAN-4492)`,
  );
  await api.call('pane.send_keys', { pane_id: paneId, keys: [...keys] });

  // Step 7: confirm the resubmit the same way; never a third keystroke, never a second paste.
  after = await confirmCleared();
  if (after === 'cleared') return report('resubmitted', 'composer cleared after the resubmit');
  if (after === 'present') {
    return report('unsubmitted', `message still in the composer after ${label} twice; not resending (PAN-7006)`);
  }
  if (await startedWorking()) return report('resubmitted', `agent working; composer ${after}`);
  return report('unconfirmed', `composer ${after} after the resubmit`);
}
