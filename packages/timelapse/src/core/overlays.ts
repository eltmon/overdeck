/**
 * Placeholder for the player's overlays module: mount() calls attachOverlays, and a
 * later work item fills it in. It touches only this file.
 */

import type { PlayerContext } from './context.js';

export function attachOverlays(ctx: PlayerContext): () => void {
  void ctx;
  return () => {};
}
