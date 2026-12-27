/** PAN-7515: on a first visit, a read that needs the session waits for the mint instead of being refused before it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MARK = 'overdeck.session-minted';
const MINT = '/api/dashboard/session';

describe('the session of a first visit', () => {
  let asked: string[];
  let mint!: (response: Response) => void;

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    window.history.replaceState(null, '', 'http://localhost:3000/');
    asked = [];
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const path = new URL(input, 'http://localhost:3000').pathname;
      asked.push(path);
      return path === MINT ? new Promise<Response>((resolve) => { mint = resolve; }) : Promise.resolve(Response.json({}));
    }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

  /** The mint, sent as `startBootRequests` sends it. */
  const start = async () => {
    const { ensureDashboardSession } = await import('../wsTransport');
    const session = ensureDashboardSession();
    session.catch(() => {});
    await vi.waitFor(() => expect(asked).toEqual([MINT]));
    // In an object: an async function would wait for the bare promise.
    return { session };
  };
  const isSettled = async () => {
    const { firstVisitSession } = await import('../firstVisitSession');
    let settled = false;
    void firstVisitSession().then(() => { settled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    return settled;
  };
  const readers = async () => {
    const [{ fetchMachines }, { loadGitHubApp }, { fetchAnywhereStatus }] = await Promise.all([
      import('../../components/Settings/anywhere/machinesApi'), import('../../components/Settings/sections/githubAppApi'), import('../../components/Settings/anywhere/anywhereApi'),
    ]);
    return () => Promise.all([fetchMachines(), loadGitHubApp(), fetchAnywhereStatus()]);
  };
  const THREE = ['/api/machines', '/api/github/app', '/api/anywhere/status'];

  it('holds the machines, the GitHub App and the Anywhere status until the mint has answered', async () => {
    const read = await readers();
    await start();
    const answers = read();
    expect(await isSettled()).toBe(false);
    expect(asked).toEqual([MINT]);
    mint(Response.json({ csrfToken: 't' }));
    await answers;
    expect(asked.slice(1).sort()).toEqual([...THREE].sort());
  });

  it('leaves a mark, and with it nothing waits', async () => {
    const { session } = await start();
    expect(localStorage.getItem(MARK)).toBeNull();
    mint(Response.json({ csrfToken: 't' }));
    await session;
    expect(localStorage.getItem(MARK)).toBe('1');

    vi.resetModules();
    asked = [];
    const read = await readers();
    await start();
    await read();
    expect(asked.slice(1).sort()).toEqual([...THREE].sort());
  });

  it('ends the wait of a failed mint too, without a mark', async () => {
    const { session } = await start();
    expect(await isSettled()).toBe(false);
    mint(new Response(null, { status: 401 }));
    await expect(session).rejects.toThrow();
    expect(await isSettled()).toBe(true);
    expect(localStorage.getItem(MARK)).toBeNull();
  });

  it('waits for the mint when the storage cannot be read, and does not wait when no mint was sent', async () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(await isSettled()).toBe(true);
    const { session } = await start();
    expect(await isSettled()).toBe(false);
    mint(Response.json({ csrfToken: 't' }));
    await expect(session).resolves.toBeUndefined();
  });
});
