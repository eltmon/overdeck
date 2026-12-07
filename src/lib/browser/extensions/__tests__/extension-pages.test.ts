import { describe, expect, it, vi } from 'vitest';

import type { StoredTabRow, TabStore } from '../../stored-tabs.js';
import { extensionAwareRecorder, extensionAwareTabStore, extensionIdOfUrl } from '../extension-pages.js';

// PAN-6048 WI-16: extension pages in the restore list and browser history (§5.11).

const ON = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const GONE = 'nngceckbapebfimnlniiiahkandclblb';

const row = (url: string | null, history: { entries: string[]; index: number } | null): StoredTabRow => ({
  tab_id: 't1',
  owner_kind: 'issue',
  owner_ref: 'PAN-1',
  profile_id: 'default',
  url,
  title: '',
  history_json: history === null ? null : JSON.stringify(history),
  scroll_json: null,
  viewport_json: '{}',
  hidden: 0,
  opener_tab_id: null,
  position: 0,
  created_at: 1,
  updated_at: 1,
});

function storeOf(rows: StoredTabRow[]): TabStore {
  return { listRows: async () => rows, insert: vi.fn(async () => undefined), update: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) };
}

const deps = { isOn: async (profileId: string, extensionId: string) => profileId === 'default' && extensionId === ON };

describe('extensionAwareTabStore', () => {
  it("restores a removed extension's page blank and drops its history entries", async () => {
    const page = `chrome-extension://${GONE}/o.html`;
    const store = extensionAwareTabStore(storeOf([row(page, { entries: ['https://a.test/', page, 'https://b.test/'], index: 2 })]), deps);
    const [restored] = await store.listRows();
    expect(restored?.url).toBeNull();
    expect(JSON.parse(restored?.history_json ?? 'null')).toEqual({ entries: ['https://a.test/', 'https://b.test/'], index: 1 });
  });

  it("keeps a page of an extension that is on in the row's profile unchanged", async () => {
    const page = `chrome-extension://${ON}/o.html`;
    const original = row(page, { entries: [page], index: 0 });
    expect(await extensionAwareTabStore(storeOf([original]), deps).listRows()).toEqual([original]);
  });

  it('leaves web rows alone and passes writes through', async () => {
    const inner = storeOf([row('https://a.test/', null)]);
    const store = extensionAwareTabStore(inner, deps);
    expect((await store.listRows())[0]?.url).toBe('https://a.test/');
    await store.remove('t1');
    expect(inner.remove).toHaveBeenCalledWith('t1');
  });

  it('reads the extension id of a chrome-extension URL', () => {
    expect(extensionIdOfUrl(`chrome-extension://${ON}/x`)).toBe(ON);
    expect(extensionIdOfUrl('https://x.test/')).toBeNull();
  });
});

describe('extensionAwareRecorder', () => {
  it('records web pages and never extension pages', async () => {
    const record = vi.fn(async () => undefined);
    const recorder = extensionAwareRecorder(record);
    await recorder({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default', url: `chrome-extension://${ON}/o.html`, title: 'Options' });
    expect(record).not.toHaveBeenCalled();
    const visit = { owner: { kind: 'issue', issueId: 'PAN-1' } as const, profileId: 'default', url: 'https://example.com/', title: 'Example' };
    await recorder(visit);
    expect(record).toHaveBeenCalledWith(visit);
  });
});
