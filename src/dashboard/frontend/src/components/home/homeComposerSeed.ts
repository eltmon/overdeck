/**
 * PAN-6033 (checkpoint C-1) — a request to put text in the Home composer.
 * Home's "Things to try" chips call `request(text)`; HomeComposer's one
 * consumer writes the text into its input, focuses it and calls `clear()`.
 * The nonce makes the same text requested twice land twice.
 */
import { create } from 'zustand';

export interface HomeComposerSeedState {
  seed: { text: string; nonce: number } | null;
  request(text: string): void;
  clear(): void;
}

let lastNonce = 0;

export const useHomeComposerSeed = create<HomeComposerSeedState>((set) => ({
  seed: null,
  request: (text) => {
    lastNonce += 1;
    set({ seed: { text, nonce: lastNonce } });
  },
  clear: () => set({ seed: null }),
}));
