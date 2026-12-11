// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/webauthn/browser-passkey-requests.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: per-context pending state published as a stream output; hold while an agent leads.
/**
 * Passkey requests on the server tab (PAN-6046 PRD WI-22, D-12, D-13, D-15, §5.8). A port of Orca's
 * passkey guest plumbing onto a `TabChromeFeature`:
 *
 *   - install: the page-world binding and the watch script (`passkey-watch-script.ts`) on every
 *     document of the tab; the script's identifier is kept so the hold can be re-baked.
 *   - the host keeps one pending state per execution context, taking its origin from
 *     `Runtime.executionContextCreated` (Chromium's committed origin; a frame's request reports the
 *     frame's origin), else the main frame's origin. The oldest pending context is published to
 *     every viewer as `passkeyRequest` (on change and on attach); a main-frame cross-document
 *     navigation clears it.
 *   - `passkeyCancel` from the controller (and `cancelPasskeyRequest`, for agents) aborts the
 *     context's requests with `NotAllowedError`.
 *   - while an agent leads the tab (D-13), new requests are held, not passed to Chromium: the
 *     script is re-registered with the hold baked in and the policy global is set in each tracked
 *     context; when the lead ends, held requests are cancelled so the page can offer a retry.
 *
 * `passkeyRequestOf(tab)` is what agents read (status and action effects, FR-12).
 */
import type { BrowserPasskeyRequest } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { ServerTab, TabChromeFeature } from './host-types.js';
import { PASSKEY_BINDING, PASSKEY_CANCEL, PASSKEY_POLICY, passkeyWatchSource } from './passkey-watch-script.js';
import { toBrowserPasswordOrigin } from './passwords/origin.js';
import { agentLeads, onAgentLeadChanged } from './tab-control.js';
import { nativeTouchIdAvailable } from './desktop/native-passkeys.js';

interface PendingContext {
  readonly origin: string;
  readonly since: number;
  readonly sequence: number;
  held: boolean;
}

interface PasskeyTabState {
  /** Context id → its committed origin (default world of each frame). */
  readonly origins: Map<number, string>;
  readonly pending: Map<number, PendingContext>;
  scriptId: string | null;
  hold: boolean;
  published: BrowserPasskeyRequest | null;
  sequence: number;
  /** Serializes the script re-registrations of lead changes. */
  leadChange: Promise<void>;
}

const states = new WeakMap<ServerTab, PasskeyTabState>();
const platformOf = (platform: NodeJS.Platform): BrowserPasskeyRequest['platform'] =>
  platform === 'darwin' || platform === 'linux' || platform === 'win32' ? platform : 'other';

/**
 * PAN-6050 D-15: how a tab handles passkeys. Chromium's own system passkeys work on Windows; a
 * native macOS tab gets them too when the desktop configured Touch ID, so the capability patch
 * is skipped there. A native tab's request carries `desktop` for the banner's line.
 */
export function passkeyPlatformOf(
  tab: Partial<Pick<ServerTab, 'render'>>,
  platform: NodeJS.Platform = process.platform,
  touchId: boolean = nativeTouchIdAvailable(),
): { readonly supportsSystemPasskeys: boolean; readonly desktop: { readonly touchId: boolean } | undefined } {
  const native = tab.render === 'desktop';
  return {
    supportsSystemPasskeys: platform === 'win32' || (native && platform === 'darwin' && touchId),
    desktop: native ? { touchId: platform === 'darwin' && touchId } : undefined,
  };
}

const requestId = (contextId: number, entry: PendingContext) => `${contextId}:${entry.sequence}`;

/** The passkey request the tab's page is waiting on, or null. */
export const passkeyRequestOf = (tab: ServerTab): BrowserPasskeyRequest | null => states.get(tab)?.published ?? null;

function publish(tab: ServerTab, state: PasskeyTabState): void {
  let oldest: [number, PendingContext] | null = null;
  for (const entry of state.pending) if (!oldest || entry[1].since < oldest[1].since) oldest = entry;
  const next: BrowserPasskeyRequest | null = oldest
    ? {
        requestId: requestId(oldest[0], oldest[1]),
        origin: oldest[1].origin,
        requestedAt: new Date(oldest[1].since).toISOString(),
        platform: platformOf(process.platform),
        held: oldest[1].held,
        ...(tab.render === 'desktop' ? { desktop: passkeyPlatformOf(tab).desktop! } : {}),
      }
    : null;
  const previous = state.published;
  if (previous?.requestId === next?.requestId && previous?.held === next?.held) return;
  state.published = next;
  if (tab.closing) return;
  for (const viewer of tab.viewerSet) viewer.push({ type: 'passkeyRequest', request: next });
}

const evaluateIn = (tab: ServerTab, contextId: number, expression: string) =>
  tab.cdp.send('Runtime.evaluate', { expression, contextId }).catch(() => undefined);

const cancelExpression = (heldOnly: boolean) =>
  `globalThis[${JSON.stringify(PASSKEY_CANCEL)}] && globalThis[${JSON.stringify(PASSKEY_CANCEL)}](${heldOnly})`;

/** Cancels the published request: the page's promise rejects with NotAllowedError. */
export async function cancelPasskeyRequest(tab: ServerTab, id?: string): Promise<boolean> {
  const state = states.get(tab);
  const published = state?.published;
  if (!state || !published || (id !== undefined && published.requestId !== id)) return false;
  const contextId = Number(published.requestId.split(':')[0]);
  await evaluateIn(tab, contextId, cancelExpression(false));
  return true;
}

async function registerScript(tab: ServerTab, state: PasskeyTabState): Promise<void> {
  const added = (await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: passkeyWatchSource({ hold: state.hold, supportsSystemPasskeys: passkeyPlatformOf(tab).supportsSystemPasskeys }),
    runImmediately: true,
  })) as { identifier?: string };
  state.scriptId = added?.identifier ?? null;
}

/** D-13: re-bakes the hold into the script for new documents and sets it in the live ones. */
async function applyLead(tab: ServerTab, state: PasskeyTabState, lead: boolean): Promise<void> {
  if (state.hold === lead || tab.closing) return;
  state.hold = lead;
  if (state.scriptId !== null) {
    await tab.cdp
      .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: state.scriptId })
      .catch(() => undefined);
    state.scriptId = null;
  }
  await registerScript(tab, state);
  const setter = `globalThis[${JSON.stringify(PASSKEY_POLICY)}] = ${lead}`;
  for (const contextId of state.origins.keys()) await evaluateIn(tab, contextId, setter);
  // The lead ended: the requests it held are cancelled, so the page can offer a retry.
  if (!lead)
    for (const [contextId, entry] of state.pending)
      if (entry.held) await evaluateIn(tab, contextId, cancelExpression(true));
}

onAgentLeadChanged((tab, lead) => {
  const state = states.get(tab);
  if (!state) return;
  state.leadChange = state.leadChange.then(() => applyLead(tab, state, lead)).catch(() => undefined);
});

function onReport(tab: ServerTab, state: PasskeyTabState, payload: string, contextId: number): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }
  if (typeof parsed !== 'object' || parsed === null) return;
  const { pending, held } = parsed as { pending?: unknown; held?: unknown };
  if (typeof pending !== 'boolean') return;
  if (!pending) {
    state.pending.delete(contextId);
  } else {
    const existing = state.pending.get(contextId);
    if (existing) existing.held = held === true;
    else {
      const origin = state.origins.get(contextId) ?? toBrowserPasswordOrigin(tab.page.url()) ?? tab.page.url();
      state.sequence += 1;
      state.pending.set(contextId, { origin, since: Date.now(), sequence: state.sequence, held: held === true });
    }
  }
  publish(tab, state);
}

export const feature: TabChromeFeature = {
  install: async (tab) => {
    const state: PasskeyTabState = {
      origins: new Map(),
      pending: new Map(),
      scriptId: null,
      hold: agentLeads(tab),
      published: null,
      sequence: 0,
      leadChange: Promise.resolve(),
    };
    states.set(tab, state);
    tab.cdp.on(
      'Runtime.executionContextCreated',
      (event: { context?: { id?: number; origin?: string; auxData?: { isDefault?: boolean } } }) => {
        const context = event.context;
        if (
          typeof context?.id !== 'number' ||
          context.auxData?.isDefault === false ||
          typeof context.origin !== 'string'
        )
          return;
        state.origins.set(context.id, context.origin);
      },
    );
    tab.cdp.on('Runtime.executionContextDestroyed', (event: { executionContextId?: number }) => {
      if (typeof event.executionContextId !== 'number') return;
      state.origins.delete(event.executionContextId);
      if (state.pending.delete(event.executionContextId)) publish(tab, state);
    });
    tab.cdp.on('Runtime.executionContextsCleared', () => {
      state.origins.clear();
      state.pending.clear();
      publish(tab, state);
    });
    tab.cdp.on('Runtime.bindingCalled', (event: { name?: string; payload?: unknown; executionContextId?: unknown }) => {
      if (
        event.name !== PASSKEY_BINDING ||
        typeof event.payload !== 'string' ||
        typeof event.executionContextId !== 'number'
      )
        return;
      onReport(tab, state, event.payload, event.executionContextId);
    });
    // A new document in the main frame (not a same-document navigation) ends what the old one waited on.
    tab.cdp.on('Page.frameNavigated', (event: { frame?: { parentId?: string } }) => {
      if (!event.frame || event.frame.parentId !== undefined) return;
      state.pending.clear();
      publish(tab, state);
    });
    await tab.cdp.send('Runtime.enable');
    await tab.cdp.send('Page.enable');
    await tab.cdp.send('Runtime.addBinding', { name: PASSKEY_BINDING });
    await registerScript(tab, state);
  },
  onAttach: async (tab, viewer) => {
    const request = states.get(tab)?.published;
    if (request) viewer.push({ type: 'passkeyRequest', request });
  },
  input: (tab, viewer, message) =>
    Effect.promise(async () => {
      if (message.type !== 'passkeyCancel') return false;
      if (tab.control.controller === viewer.id) await cancelPasskeyRequest(tab, message.requestId);
      return true;
    }),
  dispose: (tab) => {
    states.delete(tab);
  },
};
