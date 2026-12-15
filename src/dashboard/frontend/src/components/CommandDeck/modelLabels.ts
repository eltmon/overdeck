/**
 * modelLabels — short display labels for model ids, shared by conversation
 * rows and issue rows (PAN-5293). A near-leaf module: its only import is
 * `lib/dashboard-utils.ts` (which imports nothing), and it imports no React
 * and no store, so the issue tree can use it without an import cycle through
 * ConversationList.
 */

import { getFriendlyModelName } from '../../lib/dashboard-utils';

/** Trim model IDs to a readable label, e.g. "claude-opus-4-8" → "opus-4-8". */
export function shortModel(model: string): string {
  return model
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-latest$/, '');
}

/** Model families `getFriendlyModelName` does not name, matched on the normalised id. */
const MODEL_FAMILIES: ReadonlyArray<readonly [RegExp, (version: string) => string]> = [
  [/^k(\d+)$/i, (v) => `Kimi K${v}`],
  [/^kimi-k([\d.]+)/i, (v) => `Kimi K${v}`],
  [/^glm-([\d.]+)/i, (v) => `GLM ${v}`],
  [/^minimax-m([\d.]+)/i, (v) => `MiniMax M${v}`],
];

/**
 * Display name for a conversation's model (PAN-6564), e.g. "claude-opus-5-5" →
 * "Opus 5.5", "kimi-code/k3" → "Kimi K3". Returns null when no model is
 * recorded. An unknown id falls back to `shortModel`, never to a guess.
 */
export function conversationModelLabel(model: string | null | undefined): string | null {
  if (!model) return null;
  // One leading `provider/` segment and a trailing `[…]` suffix are routing
  // details, not part of the model's name.
  const normalised = model.replace(/^[^/]+\//, '').replace(/\[[^\]]*\]$/, '');
  for (const candidate of [model, normalised]) {
    const friendly = getFriendlyModelName(candidate);
    if (friendly !== candidate) return friendly;
  }
  for (const [pattern, label] of MODEL_FAMILIES) {
    const match = pattern.exec(normalised);
    if (match) return label(match[1]);
  }
  return shortModel(normalised);
}
