/**
 * Find in page on the host (PAN-6039 WI-11, D-8, FR-6). `find` runs the find script
 * (tab-find-script.ts) in the `overdeck-chrome` world: a new text searches again, `findNext`
 * with the same text moves the active match (wrapping), and the controller gets a `findResult`.
 * `findStop` removes the highlights. A main-frame navigation ends an active search and sends an
 * empty result, so the find bar's count never describes the previous page.
 *
 * Checkpoint CP-F: highlights registered from the isolated world paint (tab-find.slow.test.ts),
 * so no main-world fallback is needed.
 */
import type { BrowserFindResult } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { Frame } from 'playwright-core';

import { pushChromeOutput } from './chrome-output.js';
import { evaluateInChromeWorld } from './chrome-probe.js';
import type { ServerTab, TabChromeFeature } from './host-types.js';
import { findCall } from './tab-find-script.js';

const EMPTY: BrowserFindResult = { text: '', activeIndex: -1, total: 0, capped: false };

interface FindState {
  /** The text of the active search, or null when none is active. */
  text: string | null;
  readonly onNavigated: (frame: Frame) => void;
}

const states = new WeakMap<ServerTab, FindState>();

/** The script's answer as a find result; anything else reads as no match. */
export function toFindResult(value: unknown, text: string): BrowserFindResult {
  const answer = (typeof value === 'object' && value !== null ? value : {}) as Partial<BrowserFindResult>;
  const total = typeof answer.total === 'number' ? answer.total : 0;
  const activeIndex = typeof answer.activeIndex === 'number' && total > 0 ? answer.activeIndex : -1;
  return { text, activeIndex, total, capped: answer.capped === true };
}

const sendResult = (tab: ServerTab, result: BrowserFindResult) =>
  pushChromeOutput(tab, { type: 'findResult', ...result }, { controllerOnly: true });

export const feature: TabChromeFeature = {
  install: async (tab) => {
    const state: FindState = {
      text: null,
      onNavigated: (frame) => {
        if (frame !== tab.page.mainFrame() || state.text === null) return;
        state.text = null;
        sendResult(tab, EMPTY);
      },
    };
    states.set(tab, state);
    tab.page.on('framenavigated', state.onNavigated);
  },
  input: (tab, _viewer, message) =>
    Effect.promise(async () => {
      const state = states.get(tab);
      if (!state) return false;
      if (message.type === 'findStop') {
        state.text = null;
        await evaluateInChromeWorld(tab, findCall('stop()'));
        return true;
      }
      if (message.type !== 'find') return false;
      const again = message.findNext && state.text === message.text;
      const call = again ? `move(${message.forward})` : `search(${JSON.stringify(message.text)})`;
      state.text = message.text;
      sendResult(tab, toFindResult(await evaluateInChromeWorld(tab, findCall(call)), message.text));
      return true;
    }),
  dispose: (tab) => {
    const state = states.get(tab);
    if (state) tab.page.off('framenavigated', state.onNavigated);
    states.delete(tab);
  },
};
