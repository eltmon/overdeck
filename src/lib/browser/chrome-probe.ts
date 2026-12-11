/**
 * The chrome probe (PAN-6039 WI-4, D-4): one isolated-world script and one CDP binding per page
 * (chrome-probe-script.ts). Each binding call is parsed and validated, and a bad payload is
 * dropped; a valid one reaches the listeners other features register with `onProbeEvent`. The
 * probe itself turns `hover` into a deduped `linkHover` for every viewer and `shortcut` into a
 * `shortcut` output for the controller.
 */
import {
  BROWSER_CLIPBOARD_MAX_TEXT,
  BROWSER_CONTEXT_MENU_SELECTION_MAX,
  BROWSER_URL_MAX_LENGTH,
} from '@overdeck/contracts';

import { pushChromeOutput } from './chrome-output.js';
import { CHROME_PROBE_BINDING, CHROME_PROBE_SCRIPT, CHROME_PROBE_WORLD } from './chrome-probe-script.js';
import type { ServerTab, TabChromeFeature } from './host-types.js';

export type ChromeProbeShortcut = 'find' | 'zoomIn' | 'zoomOut' | 'zoomReset';

/** The probe's events by kind (§6.3), after validation. */
export interface ChromeProbeEvents {
  readonly hover: { readonly url: string | null };
  readonly contextmenu: {
    readonly x: number;
    readonly y: number;
    readonly linkUrl: string | null;
    readonly imageUrl: string | null;
    readonly selectionText: string;
    readonly editable: boolean;
  };
  readonly shortcut: { readonly action: ChromeProbeShortcut };
  readonly copy: { readonly text: string };
  readonly media: { readonly audible: boolean };
  /** PAN-6048: the store's own install button was clicked on a detail page. */
  readonly storeInstall: { readonly extensionId: string };
}

export type ChromeProbeKind = keyof ChromeProbeEvents;

type Listener<K extends ChromeProbeKind> = (event: ChromeProbeEvents[K]) => void;

interface ProbeState {
  readonly listeners: Map<ChromeProbeKind, Set<Listener<ChromeProbeKind>>>;
  hover: string | null;
  readonly onBinding: (event: unknown) => void;
}

const states = new WeakMap<ServerTab, ProbeState>();

const SHORTCUTS: ReadonlySet<string> = new Set<ChromeProbeShortcut>(['find', 'zoomIn', 'zoomOut', 'zoomReset']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isUrlOrNull = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && value !== '' && value.length <= BROWSER_URL_MAX_LENGTH);
const isFinite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The validated event of one binding payload, or null to drop it. */
export function parseProbePayload(payload: string): { [K in ChromeProbeKind]: { kind: K; event: ChromeProbeEvents[K] } }[ChromeProbeKind] | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value.k) {
    case 'hover': {
      const url = value.url;
      if (!isUrlOrNull(url) || (url !== null && !/^(https?|mailto):/i.test(url))) return null;
      return { kind: 'hover', event: { url } };
    }
    case 'contextmenu': {
      const { x, y, linkUrl, imageUrl, selectionText, editable } = value;
      if (!isFinite(x) || !isFinite(y) || !isUrlOrNull(linkUrl) || !isUrlOrNull(imageUrl)) return null;
      if (typeof selectionText !== 'string' || selectionText.length > BROWSER_CONTEXT_MENU_SELECTION_MAX) return null;
      if (typeof editable !== 'boolean') return null;
      return { kind: 'contextmenu', event: { x, y, linkUrl, imageUrl, selectionText, editable } };
    }
    case 'shortcut':
      return typeof value.action === 'string' && SHORTCUTS.has(value.action)
        ? { kind: 'shortcut', event: { action: value.action as ChromeProbeShortcut } }
        : null;
    case 'copy':
      return typeof value.text === 'string' && value.text !== '' && value.text.length <= BROWSER_CLIPBOARD_MAX_TEXT
        ? { kind: 'copy', event: { text: value.text } }
        : null;
    case 'media':
      return typeof value.audible === 'boolean' ? { kind: 'media', event: { audible: value.audible } } : null;
    case 'storeInstall':
      return typeof value.extensionId === 'string' && /^[a-p]{32}$/.test(value.extensionId)
        ? { kind: 'storeInstall', event: { extensionId: value.extensionId } }
        : null;
    default:
      return null;
  }
}

const stateOf = (tab: ServerTab): ProbeState => {
  let state = states.get(tab);
  if (!state) {
    const created: ProbeState = {
      listeners: new Map(),
      hover: null,
      onBinding: (raw) => {
        const call = raw as { readonly name?: unknown; readonly payload?: unknown };
        if (call.name !== CHROME_PROBE_BINDING || typeof call.payload !== 'string') return;
        const parsed = parseProbePayload(call.payload);
        if (parsed === null) return;
        emit(tab, created, parsed.kind, parsed.event);
      },
    };
    state = created;
    states.set(tab, state);
  }
  return state;
};

function emit<K extends ChromeProbeKind>(tab: ServerTab, state: ProbeState, kind: K, event: ChromeProbeEvents[K]): void {
  if (kind === 'hover') {
    const url = (event as ChromeProbeEvents['hover']).url;
    if (url === state.hover) return;
    state.hover = url;
    pushChromeOutput(tab, { type: 'linkHover', url });
  } else if (kind === 'shortcut') {
    pushChromeOutput(tab, { type: 'shortcut', action: (event as ChromeProbeEvents['shortcut']).action }, { controllerOnly: true });
  }
  for (const listener of state.listeners.get(kind) ?? []) {
    try {
      (listener as Listener<K>)(event);
    } catch {
      // One feature's listener must not stop the others.
    }
  }
}

/**
 * Evaluates `expression` in the main frame's `overdeck-chrome` world (the probe's world, where
 * the features' page scripts live) and returns its JSON value. Chromium keys isolated worlds by
 * name, so this reaches the world the new-document scripts ran in.
 */
export async function evaluateInChromeWorld(
  tab: Pick<ServerTab, 'cdp'>,
  expression: string,
  options: { readonly awaitPromise?: boolean; readonly userGesture?: boolean } = {},
): Promise<unknown> {
  const { frameTree } = (await tab.cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const world = (await tab.cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: CHROME_PROBE_WORLD })) as {
    executionContextId: number;
  };
  const evaluated = (await tab.cdp.send('Runtime.evaluate', {
    expression,
    contextId: world.executionContextId,
    returnByValue: true,
    ...(options.awaitPromise ? { awaitPromise: true } : {}),
    // PAN-6043 (D-11): a copy needs a user gesture.
    ...(options.userGesture ? { userGesture: true } : {}),
  })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
  if (evaluated.exceptionDetails) throw new Error(`chrome world script failed: ${evaluated.exceptionDetails.text ?? 'exception'}`);
  return evaluated.result?.value;
}

/** Calls `listener` for each valid probe event of `kind` on the tab's page; returns the unsubscribe. */
export function onProbeEvent<K extends ChromeProbeKind>(tab: ServerTab, kind: K, listener: Listener<K>): () => void {
  const listeners = stateOf(tab).listeners;
  let set = listeners.get(kind);
  if (!set) {
    set = new Set();
    listeners.set(kind, set);
  }
  set.add(listener as Listener<ChromeProbeKind>);
  return () => void set.delete(listener as Listener<ChromeProbeKind>);
}

export const feature: TabChromeFeature = {
  install: async (tab) => {
    const state = stateOf(tab);
    tab.cdp.on('Runtime.bindingCalled', state.onBinding);
    // Scripts for new documents run only while the session's Page domain is on.
    await tab.cdp.send('Page.enable');
    await tab.cdp.send('Runtime.enable');
    await tab.cdp.send('Runtime.addBinding', { name: CHROME_PROBE_BINDING, executionContextName: CHROME_PROBE_WORLD });
    await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: CHROME_PROBE_SCRIPT,
      worldName: CHROME_PROBE_WORLD,
      runImmediately: true,
    });
  },
  dispose: (tab) => {
    const state = states.get(tab);
    if (!state) return;
    tab.cdp.off('Runtime.bindingCalled', state.onBinding);
    state.listeners.clear();
    states.delete(tab);
  },
};
