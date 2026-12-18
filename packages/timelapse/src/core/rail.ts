/**
 * Placeholder for the player's rail module: mount() calls attachRail, and a
 * later work item fills it in. It touches only this file.
 */

import type { PlayerContext } from './context.js';

export function attachRail(ctx: PlayerContext): () => void {
  void ctx;
  return () => {};
}
