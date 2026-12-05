import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { layer, ServerBrowser, stopServerBrowser } from '../server-browser.js';

/**
 * PAN-6037: the exported layer with its default deps, as DomainServicesLive builds it at
 * dashboard boot. A throw here would stop the dashboard, so it must build in an empty home and
 * over a damaged restore list. It never opens a real tab (the slow test does).
 */
describe('ServerBrowser default layer (PAN-6037)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6037-browser-layer-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await stopServerBrowser();
    vi.restoreAllMocks();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const withHost = <A, E>(use: (host: ServerBrowser['Service']) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* ServerBrowser);
      }).pipe(Effect.provide(layer)),
    );

  it('builds, reports status, lists no tabs and refuses an unknown conversation owner', async () => {
    const status = await withHost((host) => host.status);
    expect(status.tabs).toEqual({ total: 0, live: 0, maxTabs: 32 });
    expect(typeof status.serverEpoch).toBe('string');
    expect((await withHost((host) => host.listTabs())).tabs).toEqual([]);
    const refused = await withHost((host) => Effect.flip(host.openTab({ owner: { kind: 'conversation', name: 'no-such-conversation' } })));
    expect(refused).toMatchObject({ _tag: 'BrowserOwnerNotFoundError', reason: 'missing' });
  });

  it('builds over a restore list with damaged rows and restores the good one', async () => {
    // Create the table through the store, then write rows by hand, two of them damaged.
    await withHost((host) => host.listTabs());
    await stopServerBrowser();
    const insert = getOverdeckDatabase().prepare(
      `INSERT INTO browser_tabs (tab_id, owner_kind, owner_ref, profile_id, url, title, history_json, scroll_json, viewport_json, hidden, opener_tab_id, position, created_at, updated_at)
       VALUES (?, 'issue', 'PAN-1', 'default', ?, 'T', ?, NULL, '{"width":1280,"height":800}', 0, NULL, ?, ?, 0)`,
    );
    insert.run('good', 'https://good.test/', null, 0, 1_700_000_000_000);
    insert.run('bad-history', 'https://bad.test/', '{not json', 1, 1_700_000_000_000);
    insert.run('bad-created', 'https://bad.test/', null, 2, 'yesterday');
    const listed = await withHost((host) => host.listTabs({ includeHidden: true }));
    expect(listed.tabs.map((tab) => tab.tabId)).toEqual(['good']);
    expect(listed.tabs[0]).toMatchObject({ lifecycle: { _tag: 'Unloaded', reason: 'restored' }, navStatus: { url: 'https://good.test/' } });
  });
});
