// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/Manager.test.ts @ c60c07ab2a1
//
// PAN-6037: tabs are keyed by id with an owner field; reveal, resize and client-control
// cases are dropped with those operations; lifecycle, popupBlocked, owner and hidden
// filtering, restored tabs and unknown-tab failures are added. Every snapshot and event a
// test sees is decoded with the contracts Schema.
import { describe, expect, it } from '@effect/vitest';
import { BrowserTabEvent, BrowserTabSnapshot, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, PubSub, Schema } from 'effect';

import * as TabManager from '../tab-manager.js';

const DRAIN_LIMIT = 100;

/** The shared layer retains state between tests; owners keep counts apart. */
let nextOwner = 0;
const freshOwner = (): BrowserTabOwner => ({ kind: 'conversation', name: `conv-${++nextOwner}` });

const decodeEvent = Schema.decodeUnknownSync(BrowserTabEvent);
const decodeSnapshot = Schema.decodeUnknownSync(BrowserTabSnapshot);

/** Subscribe before publishing so the consumer cannot miss events. */
const collectEvents = Effect.gen(function* () {
  const manager = yield* TabManager.BrowserTabManager;
  const subscription = yield* manager.subscribeEvents;
  return {
    drain: PubSub.takeUpTo(subscription, DRAIN_LIMIT).pipe(
      Effect.map((events) => events.map((event) => decodeEvent(event))),
    ),
  };
});

describe('BrowserTabManager', () => {
  it.layer(TabManager.layer)((it) => {
    it.effect('opens a tab and emits opened with a normalized URL', () =>
      Effect.gen(function* () {
        const owner = freshOwner();
        const manager = yield* TabManager.BrowserTabManager;
        const collector = yield* collectEvents;

        const snapshot = decodeSnapshot(yield* manager.open({ owner, url: 'localhost:5173' }));
        expect(snapshot.tabId).toMatch(/^[\da-f-]{36}$/);
        expect(snapshot).toMatchObject({
          owner,
          profileId: 'default',
          lifecycle: { _tag: 'Live' },
          hidden: false,
          viewport: { width: 1280, height: 800 },
          navStatus: { _tag: 'Loading', url: 'http://localhost:5173/' },
        });

        const events = yield* Effect.scoped(collector.drain);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: 'opened', tabId: snapshot.tabId });
      }),
    );

    it.effect('lists two floating groups separately (PAN-6039 D-18)', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const group = `g-${++nextOwner}`;
        const other = `g-${++nextOwner}`;
        const first = yield* manager.open({ owner: { kind: 'floating', group } });
        const second = yield* manager.open({ owner: { kind: 'floating', group: other } });
        const ids = (listed: { readonly tabs: ReadonlyArray<{ readonly tabId: string }> }) => listed.tabs.map((tab) => tab.tabId);
        expect(ids(yield* manager.list({ owner: { kind: 'floating', group } }))).toEqual([first.tabId]);
        expect(ids(yield* manager.list({ owner: { kind: 'floating', group: other } }))).toEqual([second.tabId]);
        const anyFloating = ids(yield* manager.list({ anyFloating: true }));
        expect(anyFloating).toContain(first.tabId);
        expect(anyFloating).toContain(second.tabId);
      }),
    );

    it.effect('rejects an unsupported URL', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const error = yield* manager.open({ owner: freshOwner(), url: 'javascript:alert(1)' }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: 'BrowserInvalidUrlError', reason: 'unsupported-protocol' });
      }),
    );

    it.effect('keeps the tab profile across status reports', () =>
      Effect.gen(function* () {
        const owner = freshOwner();
        const manager = yield* TabManager.BrowserTabManager;
        const opened = yield* manager.open({ owner, profileId: 'work' });
        expect(opened.profileId).toBe('work');

        yield* manager.reportStatus({
          tabId: opened.tabId,
          navStatus: { _tag: 'Success', url: 'http://localhost:5173/', title: 'Dev' },
          canGoBack: true,
          canGoForward: false,
        });
        const listed = yield* manager.list({ owner });
        expect(listed.tabs.find((tab) => tab.tabId === opened.tabId)?.profileId).toBe('work');
      }),
    );

    it.effect('orders list snapshots and events with one monotonic revision and one epoch', () =>
      Effect.gen(function* () {
        const owner = freshOwner();
        const manager = yield* TabManager.BrowserTabManager;
        const collector = yield* collectEvents;
        const before = yield* manager.list({ owner });

        const opened = yield* manager.open({ owner, url: 'http://localhost:5173' });
        yield* manager.reportStatus({
          tabId: opened.tabId,
          navStatus: { _tag: 'Success', url: 'http://localhost:5173/ready', title: 'Ready' },
          canGoBack: true,
          canGoForward: false,
        });
        yield* manager.setLifecycle({ tabId: opened.tabId, lifecycle: { _tag: 'Unloaded', reason: 'freed' } });

        const events = yield* Effect.scoped(collector.drain);
        const listed = yield* manager.list({ owner });
        expect(events.map((event) => event.type)).toEqual(['opened', 'navigated', 'lifecycle']);
        for (const event of events) expect(event.serverEpoch).toBe(listed.serverEpoch);
        expect(events[0]!.revision).toBe(before.revision + 1);
        expect(events[1]!.revision).toBe(events[0]!.revision + 1);
        expect(events[2]!.revision).toBe(events[1]!.revision + 1);
        expect(listed.revision).toBe(events[2]!.revision);
        expect(listed.tabs).toHaveLength(1);
        expect(listed.tabs[0]!.lifecycle).toEqual({ _tag: 'Unloaded', reason: 'freed' });
      }),
    );

    it.effect('emits failed for a load failure and no event for an unchanged lifecycle', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const opened = yield* manager.open({ owner: freshOwner() });
        const collector = yield* collectEvents;
        yield* manager.reportStatus({
          tabId: opened.tabId,
          navStatus: { _tag: 'LoadFailed', url: 'http://localhost:9/', title: '', code: -102, description: 'ERR_CONNECTION_REFUSED' },
          canGoBack: false,
          canGoForward: false,
        });
        yield* manager.setLifecycle({ tabId: opened.tabId, lifecycle: { _tag: 'Live' } });
        const events = yield* Effect.scoped(collector.drain);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: 'failed', code: -102, description: 'ERR_CONNECTION_REFUSED' });
      }),
    );

    it.effect('clamps long titles and URLs to the contract', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const opened = yield* manager.open({ owner: freshOwner() });
        const updated = yield* manager.reportStatus({
          tabId: opened.tabId,
          navStatus: { _tag: 'Success', url: `https://example.com/${'a'.repeat(3000)}`, title: 't'.repeat(900) },
          canGoBack: false,
          canGoForward: false,
        });
        const decoded = decodeSnapshot(updated);
        expect(decoded.navStatus._tag === 'Success' && decoded.navStatus.url.length).toBe(2048);
        expect(decoded.navStatus._tag === 'Success' && decoded.navStatus.title.length).toBe(512);
      }),
    );

    it.effect('lists only the requested owner and hides hidden tabs unless asked', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const issue: BrowserTabOwner = { kind: 'issue', issueId: `PAN-${++nextOwner}` };
        const other = freshOwner();
        const visible = yield* manager.open({ owner: issue });
        const hidden = yield* manager.open({ owner: issue, hidden: true });
        yield* manager.open({ owner: other });

        expect((yield* manager.list({ owner: issue })).tabs.map((tab) => tab.tabId)).toEqual([visible.tabId]);
        expect((yield* manager.list({ owner: issue, includeHidden: true })).tabs.map((tab) => tab.tabId)).toEqual([
          visible.tabId,
          hidden.tabId,
        ]);
      }),
    );

    it.effect('re-creates a restored tab with its id, lifecycle and status', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const restored = decodeSnapshot(
          yield* manager.open({
            owner: freshOwner(),
            tabId: 'restored-tab',
            lifecycle: { _tag: 'Unloaded', reason: 'restored' },
            navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' },
            canGoBack: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        );
        expect(restored).toMatchObject({
          tabId: 'restored-tab',
          lifecycle: { _tag: 'Unloaded', reason: 'restored' },
          canGoBack: true,
          createdAt: '2026-12-01T00:00:00.000Z',
        });
      }),
    );

    it.effect('publishes popupBlocked against the opener tab', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        const opener = yield* manager.open({ owner: freshOwner() });
        const collector = yield* collectEvents;
        yield* manager.popupBlocked({ openerTabId: opener.tabId, reason: 'tab_limit_reached', url: 'https://x.test/' });
        const events = yield* Effect.scoped(collector.drain);
        expect(events).toEqual([expect.objectContaining({ type: 'popupBlocked', tabId: opener.tabId, reason: 'tab_limit_reached' })]);
      }),
    );

    it.effect('close removes only that tab and gives it its own revision', () =>
      Effect.gen(function* () {
        const owner = freshOwner();
        const manager = yield* TabManager.BrowserTabManager;
        const a = yield* manager.open({ owner, url: 'http://localhost:5173' });
        const b = yield* manager.open({ owner, url: 'http://localhost:3000' });
        const collector = yield* collectEvents;

        yield* manager.close(a.tabId);

        const events = yield* Effect.scoped(collector.drain);
        const listed = yield* manager.list({ owner });
        expect(events).toEqual([expect.objectContaining({ type: 'closed', tabId: a.tabId })]);
        expect(listed.revision).toBe(events[0]!.revision);
        expect(listed.tabs.map((tab) => tab.tabId)).toEqual([b.tabId]);
      }),
    );

    it.effect('fails with tab_not_found for an unknown tab', () =>
      Effect.gen(function* () {
        const manager = yield* TabManager.BrowserTabManager;
        for (const failure of [
          yield* manager.close('missing').pipe(Effect.flip),
          yield* manager.get('missing').pipe(Effect.flip),
          yield* manager.setLifecycle({ tabId: 'missing', lifecycle: { _tag: 'Live' } }).pipe(Effect.flip),
        ]) {
          expect(failure).toMatchObject({ _tag: 'BrowserTabNotFoundError', tabId: 'missing' });
        }
      }),
    );
  });
});
