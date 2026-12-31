/**
 * Readiness of a pi-family (pi or omp) conversation: when its TUI accepts input.
 * Split from `conversation-runtime.ts`, which re-exports the two public functions.
 */
import { stat } from 'node:fs/promises';

import { getHarnessBehavior } from '../runtimes/behavior.js';
import { piFifoPaths } from '../runtimes/pi-fifo.js';
import { getPiFamilyProfile } from '../runtimes/pi-family.js';
import type { RuntimeName } from '../runtimes/types.js';

async function fileExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
/**
 * The conversation pane's screen on the host's backend (PAN-3921): tmux
 * `capture-pane`, or Herdr `pane.read`. `''` when it cannot be read yet — a
 * readiness waiter keeps polling until its own deadline.
 */
async function readConversationPane(tmuxSession: string, lines: number): Promise<string> {
  const { readAgentPaneText } = await import('../terminal-backends/agent-pane-io.js');
  return readAgentPaneText(tmuxSession, lines, undefined, 'visible').catch(() => '');
}
function isPiTuiInputReady(snapshot: string): boolean {
  return /^\s*[❯›>]\s/m.test(snapshot)
    || /(?:^|\s)0(?:\.\d+)?%\s+context\s+used\b/i.test(snapshot)
    // pi 0.85 (PAN-5212): the editor box has no prompt glyph; the footer
    // under it reads `0.0%/131k (auto)` once the TUI accepts input.
    || /(?:^|\s)\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmM]?\b/.test(snapshot);
}
/**
 * Wait until a pi-family (pi or omp) conversation accepts input.
 *
 * For pi the deterministic signal is the Overdeck extension's `ready.json`,
 * written at `session_start` (PAN-5223; `readyFileMeansInteractive` in the
 * pi-family profile). spawnConversationSession deletes any previous one
 * before the launch, so only this launch's file counts. The TUI text match is
 * kept as an either-or fallback, and is the only signal for omp. On Herdr it currently sees
 * no text: Overdeck's `pane.read` reader returns '' (it reads `result.text`,
 * herdr 0.9.1 answers `{ read: { text } }`), tracked separately.
 */
export async function waitForPiTuiReady(tmuxSession: string, timeoutMs = 60_000, harness?: RuntimeName): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const readyPath = harness && getPiFamilyProfile(harness).readyFileMeansInteractive ? piFifoPaths(tmuxSession).readyPath : null;
  let stableV17FooterPolls = 0;
  while (Date.now() < deadline) {
    if (readyPath && await fileExists(readyPath)) {
      console.log(`[conversations] Pi-family extension ready.json present for ${tmuxSession}`);
      return true;
    }
    const snapshot = await readConversationPane(tmuxSession, 40);
    const mcpConnecting = /Connecting to MCP servers/i.test(snapshot) && !/MCP finished/i.test(snapshot);
    // omp v17 paints its footer before MCP startup and redraws again afterward.
    stableV17FooterPolls = /⬢[^\n]*[◕◉]/.test(snapshot) && !mcpConnecting ? stableV17FooterPolls + 1 : 0;
    if (isPiTuiInputReady(snapshot) || stableV17FooterPolls >= 21) {
      console.log(`[conversations] Pi TUI ready for ${tmuxSession}`);
      return true;
    }
    await new Promise<void>((r) => setTimeout(r, 250));
  }
  console.warn(`[conversations] Timed out waiting for Pi TUI to render in ${tmuxSession}`);
  return false;
}
/** The readiness failure for a pi-family conversation, naming the real harness (PAN-5223). */
export function piFamilyNotReadyMessage(tmuxSession: string, harness: RuntimeName): string {
  return `${getHarnessBehavior(harness).displayName} (${harness}) did not become interactive in ${tmuxSession} within the startup window: `
    + 'the Overdeck extension wrote no ready.json and the TUI never showed its input prompt. '
    + 'Check the pane for a startup error, and that the extension bundle exists (pan doctor).';
}
