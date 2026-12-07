/**
 * Extension pages in the restore list and browser history (PAN-6048 §5.11), after P16's document
 * pattern (`documents/document-address.ts`).
 *
 * - `extensionAwareTabStore` keeps a `chrome-extension://<id>/…` row URL, and history entry, only
 *   while `<id>` is installed and turned on in the row's profile. Otherwise the row restores with
 *   `url: null` and without those history entries, so the tab comes back blank and never loads a
 *   page of an extension that is gone or off.
 * - `extensionAwareRecorder` never records an extension page in browser history.
 */
import type { HistoryPageVisit } from '../history-store.js';
import type { StoredTabRow, TabStore } from '../stored-tabs.js';
import { createSqliteExtensionInstallStore, type ExtensionInstallStore } from './install-store.js';

const EXTENSION_URL = /^chrome-extension:\/\/([a-p]{32})(\/|$)/i;

export interface ExtensionPageDeps {
  /** Whether the extension is installed and turned on in the profile. */
  readonly isOn: (profileId: string, extensionId: string) => Promise<boolean>;
}

export function extensionPageDeps(store: Pick<ExtensionInstallStore, 'getInstall' | 'getProfileState'> = createSqliteExtensionInstallStore()): ExtensionPageDeps {
  return {
    isOn: async (profileId, extensionId) =>
      (await store.getInstall(extensionId)) !== null && (await store.getProfileState(profileId, extensionId))?.enabled === true,
  };
}

/** The extension id of a `chrome-extension:` URL, or null. */
export function extensionIdOfUrl(url: string): string | null {
  return EXTENSION_URL.exec(url)?.[1]?.toLowerCase() ?? null;
}

/** Wraps the restore list so pages of extensions that are gone or off restore blank. */
export function extensionAwareTabStore(store: TabStore, deps: ExtensionPageDeps = extensionPageDeps()): TabStore {
  return {
    ...store,
    listRows: async () => {
      const rows = await store.listRows();
      const answers = new Map<string, Promise<boolean>>();
      const allowed = (profileId: string, url: string): Promise<boolean> => {
        const extensionId = extensionIdOfUrl(url);
        if (extensionId === null) return Promise.resolve(!/^chrome-extension:/i.test(url));
        const key = `${profileId}\n${extensionId}`;
        let answer = answers.get(key);
        if (!answer) {
          answer = deps.isOn(profileId, extensionId).catch(() => false);
          answers.set(key, answer);
        }
        return answer;
      };
      return Promise.all(
        rows.map(async (row): Promise<StoredTabRow> => {
          const url = row.url !== null && !(await allowed(row.profile_id, row.url)) ? null : row.url;
          let historyJson = row.history_json;
          if (historyJson !== null) {
            try {
              const history = JSON.parse(historyJson) as { entries?: unknown; index?: unknown };
              if (Array.isArray(history.entries)) {
                const keep = await Promise.all(history.entries.map((entry) => (typeof entry === 'string' ? allowed(row.profile_id, entry) : true)));
                if (keep.includes(false)) {
                  const index = typeof history.index === 'number' ? history.index : 0;
                  const entries = history.entries.filter((_, position) => keep[position]);
                  const removedBefore = keep.slice(0, index).filter((kept) => !kept).length;
                  historyJson = JSON.stringify({ ...history, entries, index: Math.max(0, Math.min(index - removedBefore, entries.length - 1)) });
                }
              }
            } catch {
              // A damaged column is left for the row decoder to skip.
            }
          }
          return { ...row, url, history_json: historyJson };
        }),
      );
    },
  };
}

/** Wraps the history recorder so extension pages are never recorded. */
export function extensionAwareRecorder(recordVisit: (visit: HistoryPageVisit) => Promise<void>): (visit: HistoryPageVisit) => Promise<void> {
  return async (visit) => {
    if (/^chrome-extension:/i.test(visit.url)) return;
    return recordVisit(visit);
  };
}
