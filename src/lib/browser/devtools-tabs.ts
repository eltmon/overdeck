/**
 * The DevTools sockets of each tab (PAN-6049 WI-3, browser epic P13): the per-tab limit (D-10),
 * the pending Inspect window (D-12) and the Memory Saver hold (D-15).
 *
 * `inspectSink` lets `tab-context-menu.ts` request an Inspect without importing dashboard code:
 * the DevTools route registers its registry's `requestInspect` with `setDevToolsInspectSink`.
 * The route registers it the first time a DevTools route runs, and the dock's Inspect sends its
 * request before the dock's open request, so on a fresh server the sink holds the latest request
 * and replays it on registration when it is younger than DEVTOOLS_PENDING_INSPECT_MS.
 */
import { BROWSER_DEVTOOLS_MAX_PER_TAB } from '@overdeck/contracts';

import type { DevToolsRelay } from './devtools-relay.js';

/** How long an Inspect waits for a DevTools socket of its tab (D-12). */
export const DEVTOOLS_PENDING_INSPECT_MS = 10_000;

type AttachedRelay = Pick<DevToolsRelay, 'inspect' | 'close'>;

export interface DevToolsTabs {
  count(tabId: string): number;
  /** Adds a socket's relay; the result detaches it, or `limit` when the tab is full. */
  attach(tabId: string, relay: AttachedRelay): (() => void) | 'limit';
  /** Inspects on every socket of the tab and keeps the node for a socket that attaches soon. */
  requestInspect(tabId: string, backendNodeId: number): void;
  /** The tab closed: closes its relays and drops its pending Inspect. */
  closeTab(tabId: string): void;
}

interface TabEntry {
  readonly relays: Set<AttachedRelay>;
  hold: Promise<(() => void) | null> | null;
}

export function createDevToolsTabs(deps: {
  readonly now: () => number;
  /** Keeps Memory Saver from unloading the tab; resolves to the release function. */
  readonly protect: (tabId: string) => Promise<() => void>;
}): DevToolsTabs {
  const tabs = new Map<string, TabEntry>();
  const pending = new Map<string, { readonly backendNodeId: number; readonly at: number }>();

  const release = (tabId: string, entry: TabEntry) => {
    const hold = entry.hold;
    entry.hold = null;
    if (tabs.get(tabId) === entry) tabs.delete(tabId);
    void hold?.then((done) => done?.());
  };

  return {
    count: (tabId) => tabs.get(tabId)?.relays.size ?? 0,

    attach(tabId, relay) {
      let entry = tabs.get(tabId);
      if (entry && entry.relays.size >= BROWSER_DEVTOOLS_MAX_PER_TAB) return 'limit';
      if (!entry) {
        entry = { relays: new Set(), hold: null };
        tabs.set(tabId, entry);
      }
      entry.relays.add(relay);
      if (!entry.hold) entry.hold = deps.protect(tabId).catch(() => null);
      const inspect = pending.get(tabId);
      if (inspect && deps.now() - inspect.at < DEVTOOLS_PENDING_INSPECT_MS) relay.inspect(inspect.backendNodeId);
      const owner = entry;
      let attached = true;
      return () => {
        if (!attached) return;
        attached = false;
        owner.relays.delete(relay);
        if (owner.relays.size === 0) release(tabId, owner);
      };
    },

    requestInspect(tabId, backendNodeId) {
      pending.set(tabId, { backendNodeId, at: deps.now() });
      for (const relay of tabs.get(tabId)?.relays ?? []) relay.inspect(backendNodeId);
    },

    closeTab(tabId) {
      pending.delete(tabId);
      const entry = tabs.get(tabId);
      if (!entry) return;
      const relays = [...entry.relays];
      entry.relays.clear();
      release(tabId, entry);
      for (const relay of relays) void relay.close();
    },
  };
}

let sink: ((tabId: string, backendNodeId: number) => void) | null = null;
/** The latest Inspect requested before any sink was registered. */
let held: { readonly tabId: string; readonly backendNodeId: number; readonly at: number } | null = null;

/** Registers where `inspectSink` sends Inspect requests (the DevTools route's registry). */
export function setDevToolsInspectSink(fn: (tabId: string, backendNodeId: number) => void): void {
  sink = fn;
  const request = held;
  held = null;
  if (request && Date.now() - request.at < DEVTOOLS_PENDING_INSPECT_MS) fn(request.tabId, request.backendNodeId);
}

/** Requests an Inspect of `backendNodeId` in the tab's DevTools; held for the first sink when none exists yet. */
export function inspectSink(tabId: string, backendNodeId: number): void {
  if (sink) sink(tabId, backendNodeId);
  else held = { tabId, backendNodeId, at: Date.now() };
}
