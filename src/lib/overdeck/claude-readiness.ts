import { stripVTControlCharacters } from 'node:util';

import { CONVERSATION_SESSION_ENDED_MARKER } from '../launcher-generator.js';
import { LEGACY_TMUX_PROBE_TIMEOUT_MS, queryTmuxSession } from '../agents/tmux-session-query.js';
import { parsePaneChoiceMenu } from '../pane-choice-menu.js';
import { readAgentPaneText } from '../terminal-backends/agent-pane-io.js';
import { hostTerminalBackendName } from '../terminal-backends/select.js';
import { exactPaneTarget, tmuxExecAsync } from '../tmux.js';
import { paneTreeHasHarnessProcess, readProcessTable } from '../tmux-process-tree.js';
import { withoutSecrets } from './start-failure.js';

/**
 * The head of the launcher's "session ended" line. The full marker is 84
 * characters and soft-wraps in a narrower pane (a dashboard client attached
 * during the wait resizes it), so the match uses this prefix, which fits on
 * one line at any usable width (review of #4137).
 */
const SESSION_ENDED_PREFIX = CONVERSATION_SESSION_ENDED_MARKER.slice(0, CONVERSATION_SESSION_ENDED_MARKER.indexOf('.') + 1);

/**
 * Claude Code startup dialogs that take focus before the composer can (PAN-4738).
 * Their option rows start with the same ❯ the composer prompt does, so a ❯ alone
 * does not prove the composer is ready. Matched by exact title from the binary.
 */
const BLOCKING_STARTUP_DIALOG_TITLES = ['Make auto mode your default permission mode?'] as const;

function blockingStartupDialogTitle(paneText: string): string | null {
  return BLOCKING_STARTUP_DIALOG_TITLES.find((title) => paneText.includes(title)) ?? null;
}

/**
 * The error for a harness that exited before its conversation started, with
 * the last pane lines the harness printed (its exit reason, when it gave one).
 * The launcher's own "session ended" line, wrapped or not, is not part of the
 * reason: everything from its prefix on is dropped.
 */
function harnessEarlyExitError(paneText: string, sessionGone = false): Error {
  const markerAt = paneText.lastIndexOf(SESSION_ENDED_PREFIX);
  const lines = (markerAt === -1 ? paneText : paneText.slice(0, markerAt))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = withoutSecrets(lines.slice(-5).join(' | ')).slice(-500); // in this order: half a token looks like none
  // Neutral wording: the launcher can exit before Claude Code ever starts (an
  // unreadable launch-context file), and then the session is gone too.
  const what = sessionGone
    ? 'The conversation process exited before it was ready; its tmux session is gone, so the launcher itself exited'
    : 'The conversation process exited before it was ready';
  return new Error(tail ? `${what}. Last output: ${tail}` : `${what}, with no output in its pane.`);
}

/**
 * What the deadline probe could establish about the pane. Only `session-gone`
 * and `harness-gone` are answers; `unknown` means a tmux or `ps` call failed
 * (a server hiccup, a socket race during a reload), which says nothing about
 * the harness, so it must never become a spawn error (review of #4137).
 */
export type HarnessExitProbe = 'alive' | 'session-gone' | 'harness-gone' | 'unknown';

/**
 * The deadline probe on the host's backend. On Herdr (PAN-3921) the
 * backend-aware liveness module answers; the tmux path below keeps its
 * three-part session query, so a tmux error stays `unknown`.
 */
async function probeHarnessExit(tmuxSession: string): Promise<HarnessExitProbe> {
  if ((await hostTerminalBackendName()) === 'herdr') return probeHarnessExitOnHerdr(tmuxSession);
  return probeHarnessExitOnTmux(tmuxSession);
}

/**
 * A Herdr conversation execs its harness with no keep-alive loop, so a harness
 * that exited leaves no pane (`no-session`) or an exited agent: both are
 * `harness-gone` (the tmux wording about a launcher exit does not apply). Only
 * a confirmed answer counts; an indeterminate probe is `unknown`.
 */
async function probeHarnessExitOnHerdr(agentId: string): Promise<HarnessExitProbe> {
  const { isAlive } = await import('../agents/liveness.js');
  const verdict = await isAlive(agentId, { backend: 'herdr' }).catch(() => null);
  if (!verdict) return 'unknown';
  if (verdict.alive) return 'alive';
  if (verdict.reason === 'no-session' || verdict.reason === 'pane-dead' || verdict.reason === 'runtime-missing') return 'harness-gone';
  return 'unknown';
}

async function probeHarnessExitOnTmux(tmuxSession: string): Promise<HarnessExitProbe> {
  const session = await queryTmuxSession(tmuxSession);
  if (session === 'missing') return 'session-gone';
  if (session === 'error') return 'unknown';
  let panePids: number[];
  try {
    const { stdout } = await tmuxExecAsync(['list-panes', '-t', exactPaneTarget(tmuxSession), '-F', '#{pane_pid}'], {
      encoding: 'utf-8',
      timeout: LEGACY_TMUX_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    panePids = String(stdout)
      .split('\n')
      .map((value) => Number.parseInt(value.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return 'unknown';
  }
  if (panePids.length === 0) return 'unknown';
  let psTable: string;
  try {
    psTable = await readProcessTable();
  } catch {
    return 'unknown';
  }
  return paneTreeHasHarnessProcess(panePids, psTable) ? 'alive' : 'harness-gone';
}

/**
 * Wait for Claude Code's prompt. A harness that exits first leaves only the
 * launcher's keep-alive loop holding the pane, which reads as a live, empty
 * conversation (PAN-3827), so that exit is thrown as a spawn error. A known
 * blocking startup dialog (PAN-4738) is not readiness either, even though its
 * focused option row also starts with ❯: it becomes a spawn error naming the
 * dialog once the deadline passes with it still on screen.
 */
export async function waitForClaudeReady(tmuxSession: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  // The last non-empty capture: once the session is gone, captures come back
  // empty, and the launcher's last words are in the capture before that.
  let output = '';
  while (Date.now() < deadline) {
    // The host's backend (PAN-3921): tmux `capture-pane`, or Herdr `pane.read`
    // of the visible screen. A pane that cannot be read yet polls on.
    const capture = await readAgentPaneText(tmuxSession, 200, undefined, 'visible').catch(() => '');
    if (capture.trim()) output = capture;
    if (capture.includes(SESSION_ENDED_PREFIX)) throw harnessEarlyExitError(capture);
    if (capture.includes('❯') && !blockingStartupDialogTitle(capture)) {
      console.log(`[conversations] Claude Code ready in ${tmuxSession}`);
      return;
    }
    await new Promise<void>((r) => setTimeout(r, 500));
  }
  const probe = await probeHarnessExit(tmuxSession);
  if (probe === 'session-gone' || probe === 'harness-gone') throw harnessEarlyExitError(output, probe === 'session-gone');
  const dialog = blockingStartupDialogTitle(output);
  if (dialog) {
    throw new Error(
      `Claude Code is waiting on its "${dialog}" startup dialog, so the first message was not sent. ` +
      'Answer the dialog in the conversation\'s terminal, then send the message again.',
    );
  }
  console.warn(`[conversations] Timed out waiting for Claude Code prompt in ${tmuxSession} (harness probe: ${probe})`);
}

export const RESUME_SURFACE_TIMEOUT_MS = 20_000;
export const RESUME_SURFACE_POLL_MS = 250;
export const POST_DELIVERY_SURVIVAL_MS = 2_000;
const SURVIVAL_POLL_MS = 500;
const PROBE_EVERY_N_READS = 4;

export type ClaudeResumeSurface =
  | { readonly kind: 'composer' }
  | { readonly kind: 'blocking-menu'; readonly title: string }
  | { readonly kind: 'unsettled'; readonly lastOutput: string };

/** The harness exited during a resume; the message carries its last pane lines. */
export class ClaudeResumeExitError extends Error {
  override readonly name = 'ClaudeResumeExitError';
}

export interface ClaudeResumeSurfaceDeps {
  read: (session: string) => Promise<string>;
  probe: (session: string) => Promise<HarnessExitProbe>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultResumeSurfaceDeps: ClaudeResumeSurfaceDeps = {
  read: (session) => readAgentPaneText(session, 200, undefined, 'visible'),
  probe: probeHarnessExit,
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** Mirrors harnessEarlyExitError, worded for a resume rather than a spawn. */
function resumeExitError(paneText: string): ClaudeResumeExitError {
  const markerAt = paneText.lastIndexOf(SESSION_ENDED_PREFIX);
  const lines = (markerAt === -1 ? paneText : paneText.slice(0, markerAt))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = withoutSecrets(lines.slice(-5).join(' | ')).slice(-500); // in this order: half a token looks like none
  return new ClaudeResumeExitError(
    tail
      ? `Claude Code exited while the conversation was resuming, so the resume failed. Last output: ${tail}`
      : 'Claude Code exited while the conversation was resuming, so the resume failed, with no output in its pane.',
  );
}

/**
 * Is a Claude Code composer visible on screen (D-4): at least two rule rows,
 * the first non-blank row strictly between the last two starts with a cursor
 * (❯ or ›), and at most 8 non-blank rows follow the last rule — a live Herdr
 * pane's status line is 4. A blocking menu is checked first on every read, so
 * a dialog's own ❯ row never reaches here.
 */
export function claudeComposerVisible(screen: string): boolean {
  const lines = stripVTControlCharacters(screen).split('\n');
  const ruleIndices: number[] = [];
  lines.forEach((line, i) => { if (/^\s*[─━═]{6,}/.test(line)) ruleIndices.push(i); });
  if (ruleIndices.length < 2) return false;
  const bottom = ruleIndices[ruleIndices.length - 1]!;
  const top = ruleIndices[ruleIndices.length - 2]!;
  let i = top + 1;
  while (i < bottom && lines[i]!.trim() === '') i += 1;
  if (i >= bottom || !/^\s*[❯›](?:\s|$)/.test(lines[i]!)) return false;
  const trailing = lines.slice(bottom + 1).filter((line) => line.trim() !== '');
  return trailing.length <= 8;
}

/**
 * Wait for the resumed conversation's composer or a known dialog to settle
 * (D-5, D-6, FR-4, FR-6): a blocking menu wins outright, a composer must hold
 * for two consecutive reads, a confirmed harness exit throws, and 20 s with
 * neither returns 'unsettled' — nothing is typed into an unsettled pane.
 */
export async function waitForClaudeResumeSurface(
  tmuxSession: string,
  deps: Partial<ClaudeResumeSurfaceDeps> = {},
): Promise<ClaudeResumeSurface> {
  const { read, probe, sleep, now } = { ...defaultResumeSurfaceDeps, ...deps };
  const start = now();
  let lastOutput = '';
  let composerStreak = 0;
  let goneStreak = 0;
  let reads = 0;

  while (now() < start + RESUME_SURFACE_TIMEOUT_MS) {
    reads += 1;
    let screen = '';
    let readFailed = false;
    try {
      screen = await read(tmuxSession);
    } catch {
      readFailed = true;
    }
    if (screen.trim()) lastOutput = screen;

    if (screen.includes(SESSION_ENDED_PREFIX)) throw resumeExitError(screen);

    const menu = parsePaneChoiceMenu(screen, { mode: 'guard' });
    if (menu) return { kind: 'blocking-menu', title: menu.title };

    if (claudeComposerVisible(screen)) {
      composerStreak += 1;
      if (composerStreak >= 2) return { kind: 'composer' };
    } else {
      composerStreak = 0;
    }

    if (readFailed || reads % PROBE_EVERY_N_READS === 0) {
      const p = await probe(tmuxSession);
      if (p === 'session-gone' || p === 'harness-gone') {
        goneStreak += 1;
        if (goneStreak >= 2) throw resumeExitError(lastOutput);
      } else {
        goneStreak = 0;
      }
    }

    await sleep(RESUME_SURFACE_POLL_MS);
  }
  return { kind: 'unsettled', lastOutput };
}

/**
 * Confirm the harness is still alive after a resume delivery settled (D-5):
 * poll the probe every 500 ms for POST_DELIVERY_SURVIVAL_MS and throw on two
 * consecutive gone answers; one bad probe never fails a healthy resume.
 */
export async function confirmClaudeSurvivedResume(
  tmuxSession: string,
  deps: Partial<ClaudeResumeSurfaceDeps> = {},
): Promise<void> {
  const { read, probe, sleep } = { ...defaultResumeSurfaceDeps, ...deps };
  let goneStreak = 0;
  const rounds = POST_DELIVERY_SURVIVAL_MS / SURVIVAL_POLL_MS;
  for (let round = 0; round < rounds; round += 1) {
    await sleep(SURVIVAL_POLL_MS);
    const p = await probe(tmuxSession);
    if (p === 'session-gone' || p === 'harness-gone') {
      goneStreak += 1;
      if (goneStreak >= 2) {
        const screen = await read(tmuxSession).catch(() => '');
        throw resumeExitError(screen);
      }
    } else {
      goneStreak = 0;
    }
  }
}
