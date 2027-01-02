import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Effect, PubSub, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  documentAwareRecorder,
  documentAwareTabStore,
  documentPageOf,
  documentUrlForAddress,
  feature,
  type DocumentAddressDeps,
} from '../documents/document-address.js';
import { EXPIRED_DOCUMENT_URL, documentAddressOf, documentStays, documentUrlOf, mintDocumentGrant, parseDocumentUrl, revokeAllDocumentGrants } from '../documents/document-grants.js';
import { createConversation } from '../../overdeck/conversations.js';
import { markBeganInSimpleView } from '../../overdeck/home-view.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import type { BrowserHostInternals, ServerTab, ViewerHandle } from '../host-types.js';
import type { StoredTab, StoredTabRow, TabStore } from '../stored-tabs.js';

// PAN-6052 (P16) WI-B3: document addresses in the restore list, history and the tabDocument feature (D-13).

let base: string;
let project: string;
let deps: DocumentAddressDeps;

beforeEach(async () => {
  revokeAllDocumentGrants();
  base = await realpath(await mkdtemp(join(tmpdir(), 'pan-6052-address-')));
  project = join(base, 'project');
  await mkdir(join(project, 'docs'), { recursive: true });
  await writeFile(join(project, 'docs', 'a.html'), '<p>a</p>');
  await writeFile(join(project, 'docs', 'b.pdf'), '%PDF');
  await writeFile(join(project, 'docs', 'notes.txt'), 'x');
  await writeFile(join(base, 'outside.html'), '<p>out</p>');
  deps = { projectDirs: async () => [project] };
});

afterEach(async () => {
  revokeAllDocumentGrants();
  await rm(base, { recursive: true, force: true });
});

const address = (path: string) => pathToFileURL(path).href;

describe('the folder of a simple thing (PAN-8319)', () => {
  const thing = (name: string, simple: boolean) => {
    const cwd = join(base, 'Overdeck', name);
    createConversation({ name, tmuxSession: name, cwd, harness: 'claude-code' });
    if (simple) markBeganInSimpleView(name);
    return cwd;
  };

  beforeEach(() => {
    vi.stubEnv('HOME', base);
    vi.stubEnv('OVERDECK_HOME', join(base, 'overdeck-home'));
  });
  afterEach(() => {
    closeOverdeckDatabase();
    vi.unstubAllEnvs();
  });

  it('marks every page of it, whoever asks, also when the address is opened again', async () => {
    const cwd = thing('game', true);
    await mkdir(join(cwd, 'levels'), { recursive: true });
    for (const file of ['index.html', 'levels/two.html']) await writeFile(join(cwd, file), '<p>x</p>');

    for (const projectDirs of [[], [base]]) {
      for (const file of ['index.html', 'levels/two.html']) {
        const url = await documentUrlForAddress(address(join(cwd, file)), { projectDirs: async () => projectDirs });
        expect(documentStays(url)).toBe(true);
        expect(documentStays(await documentUrlForAddress(documentAddressOf(url)!, { projectDirs: async () => projectDirs }))).toBe(true);
      }
    }
    expect(documentStays(await documentUrlForAddress(address(join(project, 'docs', 'a.html')), deps))).toBe(false);
  });

  it('opens no other folder below Overdeck', async () => {
    const cwd = thing('full', false);
    thing('game', true);
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, 'index.html'), '<p>x</p>');
    await writeFile(join(base, 'Overdeck', 'index.html'), '<p>x</p>');
    for (const path of [join(cwd, 'index.html'), join(base, 'Overdeck', 'index.html')]) {
      await expect(documentUrlForAddress(address(path), deps)).rejects.toMatchObject({ code: 'document_outside_projects' });
    }
  });
});

describe('documentUrlForAddress', () => {
  it('mints a grant URL for a document inside a registered project', async () => {
    const url = await documentUrlForAddress(address(join(project, 'docs', 'a.html')), deps);
    expect(url).toMatch(/^https:\/\/[0-9a-f]{32}\.doc\.overdeck\.invalid\/a\.html$/);
    expect(documentAddressOf(url)).toBe(address(join(project, 'docs', 'a.html')));
  });

  it('refuses files outside every project, other types and missing files', async () => {
    await expect(documentUrlForAddress(address(join(base, 'outside.html')), deps)).rejects.toMatchObject({ code: 'document_outside_projects' });
    await expect(documentUrlForAddress(address(join(project, 'docs', 'notes.txt')), deps)).rejects.toMatchObject({ code: 'invalid_document' });
    await expect(documentUrlForAddress(address(join(project, 'docs', 'gone.html')), deps)).rejects.toMatchObject({ code: 'document_not_found' });
    await expect(documentUrlForAddress('https://example.com/a.html', deps)).rejects.toMatchObject({ code: 'invalid_document' });
  });
});

function fakeStore(rows: StoredTabRow[] = []) {
  const inserted: StoredTab[] = [];
  const updates: Array<{ tabId: string; patch: unknown }> = [];
  const store: TabStore = {
    listRows: async () => rows,
    insert: async (tab) => void inserted.push(tab),
    update: async (tabId, patch) => void updates.push({ tabId, patch }),
    remove: async () => undefined,
  };
  return { store, inserted, updates };
}

const row = (url: string, entries: string[]): StoredTabRow => ({
  tab_id: 'tab-1',
  owner_kind: 'issue',
  owner_ref: 'PAN-1',
  profile_id: 'default',
  url,
  title: 'A',
  history_json: JSON.stringify({ entries, index: entries.length - 1 }),
  scroll_json: null,
  viewport_json: '{"width":1280,"height":800}',
  hidden: 0,
  opener_tab_id: null,
  position: 0,
  created_at: 1,
  updated_at: 1,
});

describe('documentAwareTabStore', () => {
  it('stores addresses for the URL and every history entry', async () => {
    const fake = fakeStore();
    const store = documentAwareTabStore(fake.store, deps);
    const url = await documentUrlForAddress(address(join(project, 'docs', 'a.html')), deps);
    const fileAddress = address(join(project, 'docs', 'a.html'));
    await store.insert({ tabId: 'tab-1', url, history: { entries: ['https://example.com/', url], index: 1 } } as unknown as StoredTab);
    expect(fake.inserted[0]).toMatchObject({ url: fileAddress, history: { entries: ['https://example.com/', fileAddress], index: 1 } });
    await store.update('tab-1', { url, title: 'A', history: { entries: [url], index: 0 } });
    expect(fake.updates[0]).toEqual({ tabId: 'tab-1', patch: { url: fileAddress, title: 'A', history: { entries: [fileAddress], index: 0 } } });
    await store.update('tab-1', { title: 'B' });
    expect(fake.updates[1]).toEqual({ tabId: 'tab-1', patch: { title: 'B' } });
  });

  it('restores fresh grant URLs, one per address, and the expired URL for a deleted file', async () => {
    const a = address(join(project, 'docs', 'a.html'));
    const gone = address(join(project, 'docs', 'gone.html'));
    const store = documentAwareTabStore(fakeStore([row(a, ['https://example.com/', a]), { ...row(gone, [gone]), tab_id: 'tab-2' }]).store, deps);
    const [first, second] = await store.listRows();
    expect(first?.url).toMatch(/\.doc\.overdeck\.invalid\/a\.html$/);
    const entries = (JSON.parse(first?.history_json ?? '{}') as { entries: string[] }).entries;
    expect(entries).toEqual(['https://example.com/', first?.url]);
    expect(parseDocumentUrl(first?.url ?? '')?.grantId).toBe(parseDocumentUrl(entries[1] ?? '')?.grantId);
    expect(second?.url).toBe(EXPIRED_DOCUMENT_URL);
    expect(JSON.stringify([first, second])).not.toContain('file:');
  });
});

describe('documentAwareRecorder', () => {
  it('records a document visit as its address with the title, and skips an unknown grant', async () => {
    const recordVisit = vi.fn(async () => undefined);
    const record = documentAwareRecorder(recordVisit);
    const url = await documentUrlForAddress(address(join(project, 'docs', 'a.html')), deps);
    const visit = { owner: { kind: 'issue' as const, issueId: 'PAN-1' }, profileId: 'default', title: 'A page' };
    await record({ ...visit, url });
    await record({ ...visit, url: EXPIRED_DOCUMENT_URL });
    await record({ ...visit, url: 'https://example.com/' });
    expect(recordVisit.mock.calls).toEqual([
      [{ ...visit, url: address(join(project, 'docs', 'a.html')) }],
      [{ ...visit, url: 'https://example.com/' }],
    ]);
  });
});

describe('tabDocument feature', () => {
  it('pushes documentPage on attach and after navigations', async () => {
    const pdfUrl = documentUrlOf(await mintDocumentGrant(join(project, 'docs', 'b.pdf')));
    expect(documentPageOf(pdfUrl)).toMatchObject({ name: 'b.pdf', shareable: false });
    const url = await documentUrlForAddress(address(join(project, 'docs', 'a.html')), deps);
    const pushed: unknown[] = [];
    const viewer = { push: (output: unknown) => pushed.push(output) } as unknown as ViewerHandle;
    let current = url;
    const tab = { tabId: 'tab-1', closing: false, viewerSet: new Set([viewer]), page: { url: () => current } } as unknown as ServerTab;
    const events = await Effect.runPromise(PubSub.unbounded<unknown>());
    const internals = { manager: { events: Stream.fromPubSub(events) } } as unknown as BrowserHostInternals;

    await feature.install?.(tab, internals);
    await feature.onAttach?.(tab, viewer, internals);
    expect(pushed).toEqual([{ type: 'documentPage', document: { address: address(join(project, 'docs', 'a.html')), name: 'a.html', shareable: true } }]);

    current = 'https://example.com/';
    await Effect.runPromise(PubSub.publish(events, { tabId: 'tab-1', type: 'navigated', snapshot: { navStatus: { _tag: 'Success', url: current, title: '' } } }));
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1]).toEqual({ type: 'documentPage', document: null });
    feature.dispose?.(tab);
  });
});
