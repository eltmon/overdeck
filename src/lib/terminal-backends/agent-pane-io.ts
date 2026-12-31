/**
 * Read an agent's pane, and key raw input into a Herdr pane, through the
 * host's terminal backend (review of #3992, L1 and M2).
 *
 * The TUI readiness waiters and the resume-summary gate read the pane's screen.
 * They used tmux `capture-pane` alone, which answers nothing for a Herdr pane:
 * a relaunch that now lands on Herdr never looked ready, and a menu on its
 * screen was never seen.
 *
 * Conversation readiness reads through here too (PAN-3921). The polled
 * conversation reads (input target, needs-terminal, pane permission) pass
 * `legacyTmuxFallback: false`, so a Herdr host never reads them through tmux
 * (PAN-5169). Pane-choice detection parses the permission read's screen, and
 * the pane-choice answer reads and keys through here, on either backend
 * (PAN-5681). Uncached agent pane detection (`detectAwaitingInputForAgent`
 * with `cache: false`) also reads through here (PAN-5685).
 */

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { Effect } from 'effect';

import { toWellFormedText } from '../well-formed-text.js';

import { getHerdrApiClient, type HerdrApiClient } from './herdr-api.js';
import { HERDR_BLOCKED_AFTER_PASTE, HERDR_UNSUBMITTED } from './herdr-submit.js';
import { sanitizePanePasteText } from './pane-paste-text.js';
import { STEER_HERDR_KEYS, STEER_TMUX_KEYS } from './steer-keys.js';
import type { SelectorKey } from './selector-key.js';
import type { TerminalBackend } from './types.js';

/**
 * The recent text of an agent's pane on the host's backend. On tmux this is
 * `capture-pane` (which answers `''` for a missing session, as it always did);
 * on Herdr it is `pane.read` on the pane holding the agent id, and it THROWS
 * when Herdr holds no such pane or the read fails — a caller must be able to
 * tell "the screen is empty" from "the screen could not be read".
 */
export async function readAgentPaneText(
  agentId: string,
  lines: number,
  backend?: TerminalBackend,
  /** Herdr only: `visible` for readiness — `recent` is empty on a full-screen TUI's alternate screen. */
  source: 'recent' | 'visible' = 'recent',
): Promise<string> {
  const { resolveLaunchBackend } = await import('./launch.js');
  const resolved = backend ?? (await resolveLaunchBackend());
  if (resolved.name !== 'herdr') {
    const { capturePane } = await import('../tmux.js');
    return await capturePane(agentId, lines);
  }
  const { findHerdrAgentPane, readHerdrPaneText } = await import('./herdr.js');
  const pane = await findHerdrAgentPane(agentId);
  if (!pane) throw new Error(`herdr holds no pane for ${agentId}`);
  return await readHerdrPaneText(pane.paneId, lines, source);
}

/** Is the agent's pane still there: yes, no, or the probe could not tell. */
export type AgentPanePresence = 'present' | 'gone' | 'unknown';

/**
 * Presence of an agent's pane on the host's backend, for waiters that poll it
 * (review of #4018, L4). On Herdr this is `probeHerdrAgentLiveness`, which
 * keeps a socket timeout apart from "no such agent": `agentPaneExists` folds
 * both into false, so one slow `agent.get` ended a readiness wait. On tmux it
 * is `has-session`, as before.
 */
export async function probeAgentPane(agentId: string, backend?: TerminalBackend): Promise<AgentPanePresence> {
  const { resolveLaunchBackend } = await import('./launch.js');
  const resolved = backend ?? (await resolveLaunchBackend());
  if (resolved.name !== 'herdr') {
    const { sessionExists } = await import('../tmux.js');
    return (await Effect.runPromise(sessionExists(agentId))) ? 'present' : 'gone';
  }
  const { probeHerdrAgentLiveness } = await import('./herdr.js');
  const probe = await probeHerdrAgentLiveness(agentId);
  if (probe.kind === 'alive') return 'present';
  if (probe.kind === 'indeterminate') return 'unknown';
  return 'gone';
}

/**
 * Herdr's logical key name for a tmux `send-keys` key name. `enter` is the key
 * the Herdr adapter's own launch path sends; the others follow Herdr's
 * lower-case logical names (`esc`, `ctrl+c` in its agent skill). Herdr
 * validates every key before writing any byte, so an unknown name fails the
 * whole call without typing anything.
 */
function toHerdrKey(tmuxKey: string): string {
  switch (tmuxKey) {
    case 'Enter': return 'enter';
    case 'Escape': return 'esc';
    case 'Up': return 'up';
    case 'Down': return 'down';
    default: return tmuxKey.toLowerCase();
  }
}

/**
 * Send raw keys to a Herdr pane with `pane.send_keys`. This is the only way to
 * answer a menu on a Herdr agent: `agent.prompt` refuses an agent that is
 * blocked on a dialog (`agent_blocked`). Throws when the call fails.
 */
export async function sendHerdrPaneKeys(
  paneId: string,
  tmuxKeys: readonly string[],
  api: HerdrApiClient = getHerdrApiClient(),
): Promise<void> {
  await api.call('pane.send_keys', { pane_id: paneId, keys: tmuxKeys.map(toHerdrKey) });
}

/** The keys ensure-main may send (PAN-4268). Never printable text, `x`, or `Left`. */
export type { SelectorKey } from './selector-key.js';

/** Read and key one agent's pane, bound to whichever backend holds it. */
export interface AgentPaneIo {
  readonly backend: 'herdr' | 'tmux';
  read(lines: number): Promise<string>;
  /** `caller` only names the sender in the tmux key log; Herdr ignores it. */
  sendKey(key: SelectorKey, caller?: string): Promise<void>;
  /** Cleans the text, pastes it in one bracketed paste and presses no key (PAN-8345). */
  pasteText(text: string): Promise<void>;
  pressSendNow(): Promise<void>;
}

/** PAN-6231: the pane receives the sanitized text, the same on both backends. */
function cleanPaneText(text: string): string {
  return sanitizePanePasteText(toWellFormedText(text));
}

/** PAN-5169: `legacyTmuxFallback: false` is the strict read the polled conversation reads use. */
export interface ResolveAgentPaneIoOptions {
  /** Default true. False: on Herdr, a pane Herdr does not hold throws instead of falling back to tmux. */
  readonly legacyTmuxFallback?: boolean;
}

/**
 * Resolve the pane once (PAN-4268). On a Herdr host with a Herdr pane for the
 * agent: `pane.read` (source `visible`) and `pane.send_keys`. Otherwise — a tmux
 * host, or a Herdr host whose agent Herdr does not hold (legacy tmux agents on
 * `tmux -L overdeck`, the same fallback `deliverAgentMessage` takes) — tmux
 * `capturePane` and `sendRawKeystroke`, unless `options.legacyTmuxFallback` is
 * `false`, in which case a Herdr host whose agent Herdr does not hold throws
 * instead of falling back.
 */
export async function resolveAgentPaneIo(
  agentId: string,
  backend?: TerminalBackend,
  options: ResolveAgentPaneIoOptions = {},
): Promise<AgentPaneIo> {
  const { resolveLaunchBackend } = await import('./launch.js');
  const resolved = backend ?? (await resolveLaunchBackend());
  if (resolved.name === 'herdr') {
    const { findHerdrAgentPane, readHerdrPaneText } = await import('./herdr.js');
    const pane = await findHerdrAgentPane(agentId);
    if (pane) {
      return {
        backend: 'herdr',
        read: (lines) => readHerdrPaneText(pane.paneId, lines, 'visible'),
        sendKey: (key) => sendHerdrPaneKeys(pane.paneId, [key]),
        pasteText: async (text) => {
          await getHerdrApiClient().call('pane.send_text', {
            pane_id: pane.paneId,
            text: `\x1b[200~${cleanPaneText(text)}\x1b[201~`,
          });
        },
        pressSendNow: async () => {
          await getHerdrApiClient().call('pane.send_keys', { pane_id: pane.paneId, keys: [...STEER_HERDR_KEYS] });
        },
      };
    }
    if (options.legacyTmuxFallback === false) throw new Error(`herdr holds no pane for ${agentId}`);
  }
  const { capturePane, sendRawKeystroke, tmuxExecAsync, exactPaneTarget, validateSessionName } = await import('../tmux.js');
  return {
    backend: 'tmux',
    read: (lines) => capturePane(agentId, lines),
    sendKey: (key, caller = 'input-target') => Effect.runPromise(sendRawKeystroke(agentId, key, caller)),
    pasteText: async (text) => {
      const sendId = randomUUID();
      const tmpFile = join(tmpdir(), `pan-pane-paste-${sendId}.txt`);
      const bufferName = `pan-pane-paste-${sendId}`;
      try {
        await writeFile(tmpFile, cleanPaneText(text), 'utf-8');
        await tmuxExecAsync(['load-buffer', '-b', bufferName, tmpFile], { encoding: 'utf-8' });
        await tmuxExecAsync(['paste-buffer', '-b', bufferName, '-p', '-t', exactPaneTarget(agentId)], { encoding: 'utf-8' });
      } finally {
        await unlink(tmpFile).catch(() => {});
      }
    },
    pressSendNow: async () => {
      validateSessionName(agentId);
      await tmuxExecAsync(['send-keys', '-t', exactPaneTarget(agentId), ...STEER_TMUX_KEYS], { encoding: 'utf-8' });
    },
  };
}

/** PAN-5353: press Claude Code's send-now chord in the agent's pane, typing no text. Throws when the press fails. */
export async function pressSendNowChord(agentId: string, backend?: TerminalBackend): Promise<void> {
  await (await resolveAgentPaneIo(agentId, backend)).pressSendNow();
}

/** How long a refusal waits for the screen before it reports without it. */
const BLOCKED_SCREEN_READ_MS = 3_000;
const BLOCKED_EXCERPT_LINES = 6;
const BLOCKED_EXCERPT_CHARS = 240;

/**
 * The last few non-empty lines of a blocked agent's screen, flattened to one
 * bounded line: control sequences and box-drawing borders removed, lines joined
 * with ` / `, and the TAIL kept when it is too long (a dialog's options and
 * footer are at the bottom). Empty when nothing readable is left.
 */
export function blockedDialogExcerpt(screen: string): string {
  const lines = stripVTControlCharacters(screen)
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u2500-\u257F]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  const excerpt = lines.slice(-BLOCKED_EXCERPT_LINES).join(' / ');
  return excerpt.length > BLOCKED_EXCERPT_CHARS ? `…${excerpt.slice(-(BLOCKED_EXCERPT_CHARS - 1))}` : excerpt;
}

/**
 * PAN-7006: true when a failed Herdr delivery left its text unsent in the
 * composer (`HERDR_BLOCKED_AFTER_PASTE`, `HERDR_UNSUBMITTED`). Redelivering
 * would paste it a second time; only Enter, or the operator, can send it.
 */
export function textLeftInComposer(failure: string | undefined): boolean {
  return failure !== undefined
    && (failure.startsWith(`refused: ${HERDR_BLOCKED_AFTER_PASTE}`) || failure.startsWith(`refused: ${HERDR_UNSUBMITTED}`));
}

/**
 * PAN-4242: true when a failed delivery was refused before any byte was typed,
 * so sending the same text again later cannot duplicate it.
 */
export function refusedBeforeTyping(failure: string | undefined): boolean {
  return failure !== undefined && failure.startsWith('refused:') && !textLeftInComposer(failure);
}

/**
 * The failure text for a Herdr prompt refusal. `agent_blocked` means the agent
 * sits at an approval or question dialog, which only keys can answer, so the
 * text says so and quotes the screen; `HERDR_BLOCKED_AFTER_PASTE` also says the
 * pasted text is waiting unsent, and `HERDR_UNSUBMITTED` that two Enters left
 * it in the composer. The instruction comes first: the
 * composer shows one ellipsized line with the whole text on hover. Reading the
 * screen is bounded and best-effort; a failed read still names the dialog.
 */
export async function describeHerdrRefusal(reason: string, paneId: string): Promise<string> {
  const hint = reason === 'agent_blocked'
    ? 'refused: agent_blocked — the agent is waiting at a dialog; open the Terminal tab to answer it'
    : reason === HERDR_BLOCKED_AFTER_PASTE
      ? `refused: ${HERDR_BLOCKED_AFTER_PASTE} — a dialog appeared after the text was pasted, so it was not submitted; open the Terminal tab to answer it, then submit the text`
      : reason === HERDR_UNSUBMITTED
        ? `refused: ${HERDR_UNSUBMITTED} — the text is in the composer but Enter did not submit it; open the Terminal tab and press Enter`
        : null;
  if (hint === null) return `refused: ${reason}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { readHerdrPaneText } = await import('./herdr.js');
    const screen = await Promise.race([
      readHerdrPaneText(paneId, 40, 'visible'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve(''), BLOCKED_SCREEN_READ_MS); }),
    ]);
    const excerpt = blockedDialogExcerpt(screen);
    return excerpt ? `${hint}: "${excerpt}"` : hint;
  } catch {
    return hint;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
