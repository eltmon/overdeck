/**
 * Placeholder for the player's controls module: mount() calls attachControls, and a
 * later work item fills it in. It touches only this file.
 */

import type { PlayerContext } from './context.js';

export function attachControls(ctx: PlayerContext): () => void {
  void ctx;
  return () => {};
}
