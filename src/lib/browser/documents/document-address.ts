/**
 * Document addresses (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-12, D-13).
 *
 * A document's stable name is its `file:///<absolute path>` address; a grant URL
 * (`https://<grant>.doc.overdeck.invalid/...`) lives only as long as the dashboard. So:
 *
 * - `documentUrlForAddress` turns an address into a fresh grant URL, after checking the file type,
 *   that the file exists, and that it lies inside a registered project or the folder of a simple
 *   thing (PAN-8319). It is the only function that mints, so every grant of such a folder `stays`.
 * - `documentAwareTabStore` writes addresses into the restore list and reads them back as fresh
 *   grant URLs. Invariant: `listRows` never returns a `file:` URL, because the host hands the
 *   restored URL to `page.goto` unnormalized; a file that cannot be opened again restores as
 *   `EXPIRED_DOCUMENT_URL`.
 * - `documentAwareRecorder` records the address in browser history, with the page title.
 * - The `tabDocument` chrome feature tells viewers which document a tab shows (`documentPage`)
 *   and what a document page was refused (`documentNotice`, at most 3 per load).
 */
import { realpath, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BROWSER_DOCUMENT_EXTENSIONS, type BrowserViewerOutput } from '@overdeck/contracts';
import { Effect, Fiber, Stream } from 'effect';

import { isInSimpleThing } from '../../overdeck/thing-folder.js';
import { BrowserCaptureError } from '../captures/capture-store.js';
import type { HistoryPageVisit } from '../history-store.js';
import type { ServerTab, TabChromeFeature } from '../host-types.js';
import type { StoredTab, StoredTabPatch, StoredTabRow, TabStore } from '../stored-tabs.js';
import { EXPIRED_DOCUMENT_URL, documentAddressOf, documentUrlOf, isDocumentUrl, isInsideDocumentRoot, mintDocumentGrant } from './document-grants.js';
import { onDocumentNotice } from './document-route.js';

/** Most notices one document load shows. */
export const DOCUMENT_NOTICES_PER_LOAD = 3;

export interface DocumentAddressDeps {
  /** The registered projects' directories. */
  readonly projectDirs: () => Promise<readonly string[]>;
}

const defaultDeps: DocumentAddressDeps = {
  // A project's directory, and its workspaces folder, which may be configured outside it.
  projectDirs: async () => {
    const { listProjectsAsync } = await import('../../projects.js');
    return (await listProjectsAsync()).flatMap((project) => {
      const workspaces = project.config.workspace?.workspaces_dir;
      return workspaces ? [project.config.path, resolve(project.config.path, workspaces)] : [project.config.path];
    });
  },
};

/** The absolute path a `file:` address names, or null when it is not one. */
export function documentPathOfAddress(address: string): string | null {
  if (!/^file:/i.test(address)) return null;
  try {
    return fileURLToPath(address);
  } catch {
    return null;
  }
}

const isDocumentFile = (path: string) => (BROWSER_DOCUMENT_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());

/**
 * The real path of a document file that a tab may open, and whether its page stays in its folder:
 * every page of a simple thing does, whatever `projectDirs` the caller passes. Throws `invalid_document` (not a file
 * address, or not .html/.htm/.pdf/.svg), `document_not_found`, or `document_outside_projects`.
 */
export async function resolveDocumentFile(address: string, deps: DocumentAddressDeps = defaultDeps): Promise<{ readonly path: string; readonly stays: boolean }> {
  const path = documentPathOfAddress(address);
  if (path === null || !isDocumentFile(path)) throw BrowserCaptureError.of('invalid_document');
  const real = await realpath(path).catch(() => null);
  const info = real === null ? null : await stat(real).catch(() => null);
  if (real === null || !info?.isFile()) throw BrowserCaptureError.of('document_not_found');
  if (!isDocumentFile(real)) throw BrowserCaptureError.of('invalid_document');
  if (await isInSimpleThing(real)) return { path: real, stays: true };
  for (const dir of await deps.projectDirs()) {
    const projectReal = await realpath(dir).catch(() => null);
    if (projectReal !== null && isInsideDocumentRoot(projectReal, real)) return { path: real, stays: false };
  }
  throw BrowserCaptureError.of('document_outside_projects');
}

/** A fresh grant URL for a `file:` address (see {@link resolveDocumentFile} for the refusals). */
export async function documentUrlForAddress(address: string, deps: DocumentAddressDeps = defaultDeps): Promise<string> {
  const { path, stays } = await resolveDocumentFile(address, deps);
  return documentUrlOf(await mintDocumentGrant(path, { stays }));
}

// ── Restore list and history ──────────────────────────────────────────────

/** A grant URL as its address; an unknown grant as the expired URL; any other URL unchanged. */
const toStored = (url: string): string => (isDocumentUrl(url) ? (documentAddressOf(url) ?? EXPIRED_DOCUMENT_URL) : url);

const storedHistory = <H extends { readonly entries: readonly string[] } | null | undefined>(history: H): H =>
  (history ? { ...history, entries: history.entries.map(toStored) } : history) as H;

/** Wraps the restore list so documents are kept as addresses and restored as fresh grant URLs. */
export function documentAwareTabStore(store: TabStore, deps: DocumentAddressDeps = defaultDeps): TabStore {
  return {
    listRows: async () => {
      const rows = await store.listRows();
      // One grant per address, so a row's URL and its history entry share it.
      const minted = new Map<string, Promise<string>>();
      const fromStored = (url: string): Promise<string> => {
        if (!/^file:/i.test(url)) return Promise.resolve(url);
        let fresh = minted.get(url);
        if (!fresh) {
          fresh = documentUrlForAddress(url, deps).catch(() => EXPIRED_DOCUMENT_URL);
          minted.set(url, fresh);
        }
        return fresh;
      };
      return Promise.all(
        rows.map(async (row): Promise<StoredTabRow> => {
          const url = row.url === null ? null : await fromStored(row.url);
          let historyJson = row.history_json;
          if (historyJson !== null) {
            try {
              const history = JSON.parse(historyJson) as { entries?: unknown };
              if (Array.isArray(history.entries)) {
                const entries = await Promise.all(history.entries.map((entry) => (typeof entry === 'string' ? fromStored(entry) : entry)));
                historyJson = JSON.stringify({ ...history, entries });
              }
            } catch {
              // A damaged column is left for the row decoder to skip.
            }
          }
          return { ...row, url, history_json: historyJson };
        }),
      );
    },
    insert: (tab: StoredTab) => store.insert({ ...tab, url: tab.url === null ? null : toStored(tab.url), history: storedHistory(tab.history) }),
    update: (tabId: string, patch: StoredTabPatch) =>
      store.update(tabId, {
        ...patch,
        ...(typeof patch.url === 'string' ? { url: toStored(patch.url) } : {}),
        ...(patch.history !== undefined ? { history: storedHistory(patch.history) } : {}),
      }),
    remove: (tabId: string) => store.remove(tabId),
  };
}

/** Wraps the history recorder: a document visit is recorded as its address; an unknown grant is skipped. */
export function documentAwareRecorder(recordVisit: (visit: HistoryPageVisit) => Promise<void>): (visit: HistoryPageVisit) => Promise<void> {
  return async (visit) => {
    if (!isDocumentUrl(visit.url)) return recordVisit(visit);
    const address = documentAddressOf(visit.url);
    if (address === null) return;
    return recordVisit({ ...visit, url: address });
  };
}

// ── The tabDocument chrome feature ────────────────────────────────────────

type DocumentPage = Extract<BrowserViewerOutput, { type: 'documentPage' }>['document'];

/** The document a tab URL shows, or null for a web page or an unknown grant. */
export function documentPageOf(url: string): DocumentPage {
  if (!isDocumentUrl(url)) return null;
  const address = documentAddressOf(url);
  const path = address === null ? null : documentPathOfAddress(address);
  if (address === null || path === null) return null;
  const name = basename(path);
  return { address, name, shareable: /\.html?$/i.test(name) };
}

interface TabDocumentState {
  readonly fiber: Fiber.Fiber<void>;
  readonly stopNotices: () => void;
  notices: number;
  last: string;
}

const states = new WeakMap<ServerTab, TabDocumentState>();

const push = (tab: ServerTab, output: BrowserViewerOutput) => {
  if (tab.closing) return;
  for (const viewer of tab.viewerSet) viewer.push(output);
};

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const state: TabDocumentState = {
      notices: 0,
      last: JSON.stringify(documentPageOf(tab.page.url())),
      fiber: Effect.runFork(
        Stream.runForEach(internals.manager.events, (event) =>
          Effect.sync(() => {
            if (event.tabId !== tab.tabId || event.type !== 'navigated') return;
            const current = states.get(tab);
            if (!current) return;
            // Each load gets its own notice budget.
            current.notices = 0;
            if (event.snapshot.navStatus._tag !== 'Success') return;
            const document = documentPageOf(event.snapshot.navStatus.url);
            const text = JSON.stringify(document);
            if (text === current.last) return;
            current.last = text;
            push(tab, { type: 'documentPage', document });
          }),
        ),
      ),
      stopNotices: onDocumentNotice((noticed, message) => {
        const current = states.get(tab);
        if (noticed !== tab || !current || current.notices >= DOCUMENT_NOTICES_PER_LOAD) return;
        current.notices += 1;
        push(tab, { type: 'documentNotice', message });
      }),
    };
    states.set(tab, state);
  },
  onAttach: async (tab, viewer) => {
    viewer.push({ type: 'documentPage', document: documentPageOf(tab.page.url()) });
  },
  dispose: (tab) => {
    const state = states.get(tab);
    states.delete(tab);
    if (!state) return;
    state.stopNotices();
    Effect.runFork(Fiber.interrupt(state.fiber));
  },
};
