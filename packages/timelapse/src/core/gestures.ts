/**
 * Placeholder for the player's gestures module: mount() calls attachGestures, and a
 * later work item fills it in. It touches only this file.
 */

import type { PlayerContext } from './context.js';

export function attachGestures(ctx: PlayerContext): () => void {
  void ctx;
  return () => {};
}
