/**
 * Chrome inputs reaching their feature (PAN-6039, §6.2). viewer-input.ts routes the seven P3
 * input types (and PAN-6046's four password and passkey inputs) here; each feature in `TAB_CHROME_FEATURES` order may claim the message, and the
 * first that returns true handles it. An input no feature claims is dropped, like an unknown
 * P2 input. A failing feature warns and the input is dropped.
 */
import { Effect } from 'effect';

import type { BrowserHostInternals, ChromeInput, ChromeInputType, ServerTab, ViewerHandle } from './host-types.js';
import { TAB_CHROME_FEATURES } from './tab-chrome.js';

const CHROME_INPUT_TYPES: ReadonlySet<string> = new Set<ChromeInputType>([
  'adjust',
  'dropStart',
  'find',
  'findStop',
  'editCommand',
  'contextAction',
  'paste',
  // PAN-6048: extension inputs, handled by tab-extensions.ts.
  'extensionAction',
  'extensionSidePanel',
  'extensionOptions',
  'extensionPin',
  'extensionMenuAction',
  'extensionCommand',
  'extensionPromptAnswer',
  'extensionNotificationClick',
  // PAN-6046: saved passwords and passkeys (tab-passwords.ts, tab-passkeys.ts).
  'passwordSaveAnswer',
  'passwordFill',
  'passwordFieldDismiss',
  'passkeyCancel',
]);

export const isChromeInput = (message: { readonly type: string }): message is ChromeInput =>
  CHROME_INPUT_TYPES.has(message.type);

export const dispatchChromeInput = (
  tab: ServerTab,
  viewer: ViewerHandle,
  message: ChromeInput,
  internals: BrowserHostInternals,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (const feature of TAB_CHROME_FEATURES) {
      if (!feature.input) continue;
      if (yield* feature.input(tab, viewer, message, internals)) return;
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.sync(() => internals.warn(`[browser] chrome input ${message.type} failed:`, cause))),
  );
