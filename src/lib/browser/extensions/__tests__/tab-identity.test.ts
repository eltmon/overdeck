import { describe, expect, it, vi } from 'vitest';

import { createTabIdentity, type IdentityTab } from '../tab-identity.js';

// PAN-6048 WI-10: Overdeck tab → chrome.tabs id and tab target, under the partition lock (D-12).

/** One partition: bringing a tab to front makes it the active tab target and the manager's answer. */
function fakePartition() {
  const log: string[] = [];
  let active = '';
  let queue: Promise<unknown> = Promise.resolve();
  const withLock = <A>(work: () => Promise<A>): Promise<A> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };
  const tab = (tabId: string, pageGeneration = 1): IdentityTab => ({
    tabId,
    pageGeneration,
    cdp: {
      send: vi.fn(async () => {
        log.push(`front:${tabId}`);
        active = tabId;
      }),
    },
  });
  const session = {
    send: vi.fn(async () => ({
      targetInfos: ['t1', 't2'].map((tabId) => ({ targetId: `target-${tabId}`, type: 'tab', embedderData: { tabActive: tabId === active } })),
    })),
    detach: async () => undefined,
  };
  const manager = {
    evaluate: vi.fn(async () => {
      log.push(`query:${active}`);
      await Promise.resolve();
      return [active === 't1' ? 101 : 202];
    }),
  };
  const identity = createTabIdentity({ withLock, session: () => session, managerWorker: async () => manager as never });
  return { identity, tab, log, session };
}

describe('createTabIdentity (D-12)', () => {
  it('maps a tab to its tab target and extension tab id, and records it as last activated', async () => {
    const { identity, tab, session } = fakePartition();
    expect(await identity.resolve(tab('t2'))).toEqual({ tabTargetId: 'target-t2', extensionTabId: 202 });
    expect(session.send).toHaveBeenCalledWith('Target.getTargets', { filter: [{ type: 'tab' }] });
    expect(identity.lastActivatedTabId()).toBe('t2');
  });

  it('serializes two concurrent mappings: the second bringToFront waits for the first answer', async () => {
    const { identity, tab, log } = fakePartition();
    const [first, second] = await Promise.all([identity.resolve(tab('t1')), identity.resolve(tab('t2'))]);
    expect(first.extensionTabId).toBe(101);
    expect(second.extensionTabId).toBe(202);
    expect(log).toEqual(['front:t1', 'query:t1', 'front:t2', 'query:t2']);
  });

  it('answers a cached mapping without bringToFront and maps a new page generation again', async () => {
    const { identity, tab, log } = fakePartition();
    const first = tab('t1', 1);
    await identity.resolve(first);
    expect(await identity.resolve(first)).toEqual({ tabTargetId: 'target-t1', extensionTabId: 101 });
    expect(log.filter((entry) => entry.startsWith('front:'))).toEqual(['front:t1']);
    const replaced = tab('t1', 2);
    await identity.resolve(replaced);
    expect(replaced.cdp.send).toHaveBeenCalledWith('Page.bringToFront');
    expect(log.filter((entry) => entry.startsWith('front:'))).toEqual(['front:t1', 'front:t1']);
    identity.forget('t1');
    expect(identity.lastActivatedTabId()).toBeNull();
  });

  it('records a person\'s action in an already-mapped tab as the last activated (D-16)', async () => {
    const { identity, tab } = fakePartition();
    await identity.resolve(tab('t1'));
    await identity.resolve(tab('t2'));
    // A later click in t1 answers from the cache; markActivated still moves the owner to t1.
    await identity.resolve(tab('t1'));
    expect(identity.lastActivatedTabId()).toBe('t2');
    identity.markActivated('t1');
    expect(identity.lastActivatedTabId()).toBe('t1');
  });

  it('refuses when no single tab target is active', async () => {
    const { identity, session } = fakePartition();
    session.send.mockResolvedValueOnce({ targetInfos: [] });
    await expect(identity.resolve({ tabId: 't1', pageGeneration: 1, cdp: { send: async () => undefined } })).rejects.toThrow('Expected one active tab target, found 0.');
  });
});
