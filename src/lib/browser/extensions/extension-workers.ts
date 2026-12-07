/**
 * The extension service workers of one partition (PAN-6048 §5.8, D-8).
 *
 * Keeps a map extensionId → Playwright `Worker` (from `context.serviceWorkers()` and the
 * `serviceworker` event, URL `chrome-extension://<id>/…`, the manager excluded). Playwright keeps
 * extension workers attached, so they do not idle out (probe P4).
 *
 * The worker shim reports by `console.debug("__overdeck_extension_event__" + JSON)`. A line over
 * `BROWSER_EXTENSION_LIMITS.eventMaxBytes` or one that fails the event schema is dropped and the
 * state stays as it was. `menus` and `action` events are change notices: the state is read again with
 * `worker.evaluate(() => self.__overdeckExtension.snapshot())`. Toolbar values for one extension tab
 * come from `chrome.action.get*` and `chrome.commands.getAll()` in the worker.
 */
import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts';
import { Option, Schema } from 'effect';
import type { BrowserContext, ConsoleMessage, Worker } from 'playwright-core';

import { MANAGER_EXTENSION_ID } from './manager-extension.js';
import { OVERDECK_EXTENSION_EVENT_PREFIX } from './worker-shim-source.js';

const Strings = Schema.Array(Schema.String);

/** The events the worker shim sends (worker-shim-source.ts). */
export const ExtensionWorkerEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal('menus') }),
  Schema.Struct({ type: Schema.Literal('action') }),
  Schema.Struct({ type: Schema.Literal('notice'), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal('notification'),
    notificationId: Schema.String,
    title: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    cleared: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal('permissionRequest'), requestId: Schema.String, permissions: Strings, origins: Strings }),
]);
export type ExtensionWorkerEvent = typeof ExtensionWorkerEvent.Type;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ExtensionWorkerEvent));

/** A context-menu item as the worker shim records it. */
export interface RecordedMenuItem {
  readonly id: string;
  readonly title: string;
  readonly type: 'normal' | 'checkbox' | 'radio' | 'separator';
  readonly checked: boolean;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly contexts: readonly string[];
  readonly documentUrlPatterns: readonly string[] | null;
  readonly targetUrlPatterns: readonly string[] | null;
  readonly parentId: string | null;
}

/** `chrome.action` values the shim recorded, globally and per extension tab id. */
export interface RecordedActionState {
  readonly global: Readonly<Record<string, unknown>>;
  readonly tabs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface ExtensionWorkerState {
  readonly menus: readonly RecordedMenuItem[];
  readonly action: RecordedActionState;
  /** The last thing the extension tried that Overdeck cannot do (D-21). */
  readonly notice: string | null;
}

/** Toolbar values of one extension for one extension tab id. */
export interface ExtensionToolbarRead {
  readonly badgeText: string;
  readonly badgeColor: string | null;
  readonly title: string;
  readonly popup: string;
  readonly enabled: boolean;
  readonly commands: readonly { readonly name: string; readonly shortcut: string | null; readonly description: string }[];
}

export type ExtensionWorkerChange =
  | { readonly kind: 'toolbarChanged' | 'menusChanged' | 'workerStarted' | 'workerStopped'; readonly extensionId: string }
  | { readonly kind: 'event'; readonly extensionId: string; readonly event: ExtensionWorkerEvent };

export interface ExtensionWorkers {
  readonly worker: (extensionId: string) => Worker | null;
  readonly state: (extensionId: string) => ExtensionWorkerState;
  /** Reads the shim's state again (after a reload, or when an event was missed). */
  readonly refresh: (extensionId: string) => Promise<ExtensionWorkerState>;
  readonly readToolbar: (extensionId: string, extensionTabId: number) => Promise<ExtensionToolbarRead | null>;
  /** Subscribes to changes; returns the unsubscribe. */
  readonly subscribe: (listener: (change: ExtensionWorkerChange) => void) => () => void;
  readonly close: () => void;
}

const EMPTY_STATE: ExtensionWorkerState = { menus: [], action: { global: {}, tabs: {} }, notice: null };

/** The extension id of a worker URL, or null for the manager and non-extension workers. */
export function extensionIdOfWorker(url: string): string | null {
  const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(url);
  return match?.[1] && match[1] !== MANAGER_EXTENSION_ID ? match[1] : null;
}

/** Parses one console line of the shim; null when it is not a valid event. */
export function parseExtensionWorkerLine(text: string): ExtensionWorkerEvent | null {
  if (!text.startsWith(OVERDECK_EXTENSION_EVENT_PREFIX)) return null;
  if (Buffer.byteLength(text, 'utf8') > BROWSER_EXTENSION_LIMITS.eventMaxBytes) return null;
  return Option.getOrNull(decodeEvent(text.slice(OVERDECK_EXTENSION_EVENT_PREFIX.length)));
}

function colorOf(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const [r, g, b, a = 255] = value.map((part) => Number(part));
  return `rgba(${r}, ${g}, ${b}, ${Math.round(((a ?? 255) / 255) * 1000) / 1000})`;
}

interface ShimSnapshot {
  readonly menus: readonly RecordedMenuItem[];
  readonly action: RecordedActionState;
}

export function watchExtensionWorkers(context: BrowserContext, options: { readonly warn: (message: string, error?: unknown) => void }): ExtensionWorkers {
  const workers = new Map<string, Worker>();
  const states = new Map<string, ExtensionWorkerState>();
  const listeners = new Set<(change: ExtensionWorkerChange) => void>();
  const detachers: Array<() => void> = [];

  const publish = (change: ExtensionWorkerChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        options.warn('[browser] extension listener failed:', error);
      }
    }
  };

  const refresh = async (extensionId: string): Promise<ExtensionWorkerState> => {
    const worker = workers.get(extensionId);
    const current = states.get(extensionId) ?? EMPTY_STATE;
    if (!worker) return current;
    const snapshot = await worker
      .evaluate(() => (globalThis as unknown as { __overdeckExtension?: { snapshot: () => unknown } }).__overdeckExtension?.snapshot() ?? null)
      .catch(() => null);
    if (snapshot === null || typeof snapshot !== 'object') return current;
    const { menus, action } = snapshot as ShimSnapshot;
    const next = { ...current, menus: Array.isArray(menus) ? menus : current.menus, action: action ?? current.action };
    states.set(extensionId, next);
    return next;
  };

  const onConsole = (extensionId: string) => (message: ConsoleMessage) => {
    const event = parseExtensionWorkerLine(message.text());
    if (event === null) return;
    if (event.type === 'menus') {
      void refresh(extensionId).then(() => publish({ kind: 'menusChanged', extensionId }));
      return;
    }
    if (event.type === 'action') {
      void refresh(extensionId).then(() => publish({ kind: 'toolbarChanged', extensionId }));
      return;
    }
    if (event.type === 'notice') states.set(extensionId, { ...(states.get(extensionId) ?? EMPTY_STATE), notice: event.text });
    publish({ kind: 'event', extensionId, event });
  };

  const track = (worker: Worker) => {
    const extensionId = extensionIdOfWorker(worker.url());
    if (extensionId === null) return;
    workers.set(extensionId, worker);
    const listener = onConsole(extensionId);
    worker.on('console', listener);
    worker.once('close', () => {
      if (workers.get(extensionId) === worker) workers.delete(extensionId);
      publish({ kind: 'workerStopped', extensionId });
    });
    detachers.push(() => worker.off('console', listener));
    publish({ kind: 'workerStarted', extensionId });
    void refresh(extensionId).then(() => {
      publish({ kind: 'menusChanged', extensionId });
      publish({ kind: 'toolbarChanged', extensionId });
    });
  };

  for (const worker of context.serviceWorkers()) track(worker);
  context.on('serviceworker', track);
  detachers.push(() => context.off('serviceworker', track));

  return {
    worker: (extensionId) => workers.get(extensionId) ?? null,
    state: (extensionId) => states.get(extensionId) ?? EMPTY_STATE,
    refresh,
    readToolbar: async (extensionId, extensionTabId) => {
      const worker = workers.get(extensionId);
      if (!worker) return null;
      const read = await worker
        .evaluate(async (tabId) => {
          const chrome = (globalThis as unknown as { chrome: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>> | undefined> }).chrome;
          const action = chrome.action;
          const call = async (name: string, details: unknown) => {
            try {
              return action && typeof action[name] === 'function' ? await action[name](details) : null;
            } catch {
              return null;
            }
          };
          let commands: unknown = [];
          try {
            commands = chrome.commands && typeof chrome.commands.getAll === 'function' ? await chrome.commands.getAll() : [];
          } catch {
            commands = [];
          }
          return {
            badgeText: await call('getBadgeText', { tabId }),
            badgeColor: await call('getBadgeBackgroundColor', { tabId }),
            title: await call('getTitle', { tabId }),
            popup: await call('getPopup', { tabId }),
            enabled: await call('isEnabled', tabId),
            commands,
          };
        }, extensionTabId)
        .catch(() => null);
      if (read === null) return null;
      const commands = Array.isArray(read.commands) ? (read.commands as Array<Record<string, unknown>>) : [];
      return {
        badgeText: typeof read.badgeText === 'string' ? read.badgeText : '',
        badgeColor: colorOf(read.badgeColor),
        title: typeof read.title === 'string' ? read.title : '',
        popup: typeof read.popup === 'string' ? read.popup : '',
        enabled: read.enabled !== false,
        commands: commands
          .filter((command) => typeof command.name === 'string')
          .map((command) => ({
            name: String(command.name),
            shortcut: typeof command.shortcut === 'string' && command.shortcut !== '' ? command.shortcut : null,
            description: typeof command.description === 'string' ? command.description : '',
          })),
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => {
      for (const detach of detachers.splice(0)) detach();
      listeners.clear();
      workers.clear();
    },
  };
}
