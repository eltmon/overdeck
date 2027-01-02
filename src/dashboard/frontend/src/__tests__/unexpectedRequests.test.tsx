/**
 * PAN-8539: the request guard of test-setup.ts forgives a request that starts after the test's own stub or page is
 * gone, and still fails every other request without a stub. A forgiven request is refused too.
 */
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { ensureDashboardSession } from '../lib/wsTransport';

const send = (url: string) => {
  void fetch(url).catch(() => {});
};
const stubFetch = () => vi.stubGlobal('fetch', vi.fn(async () => Response.json({ csrfToken: 'token' })));

function Page() {
  return <p>page</p>;
}

/** Asks when it unmounts, but only after a wait, as the Settings page does. */
function WaitingPage() {
  useEffect(() => () => {
    void Promise.resolve().then(() => send('/api/waiting-page'));
  }, []);
  return <p>page</p>;
}

// Gives the file itself a test, so that the guard's end-of-body hook also runs for the outer suite of the tests below.
it('has a test directly in the file', () => {});

describe('a request after the stub is gone', () => {
  beforeEach(() => {
    stubFetch();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await expect(fetch('/api/after-stub')).rejects.toThrow('Unexpected network request: GET /api/after-stub');
  });

  it('does not fail its test', () => {});
});

describe('a page that waits before it asks', () => {
  beforeEach(() => {
    stubFetch();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('does not fail its test', () => {
    render(<WaitingPage />);
  });
});

describe('a page that is gone', () => {
  describe('unmounted in afterEach', () => {
    afterEach(() => {
      cleanup();
      send('/api/gone-in-hook');
    });

    it('does not fail its test', () => {
      render(<Page />);
    });
  });

  describe('unmounted by a body without await', () => {
    afterEach(() => {
      send('/api/gone-in-body');
    });

    it('does not fail its test', () => {
      render(<Page />);
      cleanup();
    });
  });
});

describe('a request that still fails its test', () => {
  const failures: string[] = [];
  // `it.fails` accepts any error, so the last test checks which one each case had.
  const keepFailure = () => onTestFailed(({ task }) => {
    failures.push(...(task.result?.errors ?? []).map((error) => error.message));
  });

  it.fails('in the body without a stub', () => {
    keepFailure();
    send('/api/in-body');
  });

  it.fails('in the body after the test removed its stub', () => {
    keepFailure();
    stubFetch();
    vi.unstubAllGlobals();
    send('/api/in-body-after-stub');
  });

  describe('after the end of a test without stub or page', () => {
    afterEach(() => {
      send('/api/after-plain-test');
    });

    it.fails('fails', () => {
      keepFailure();
    });
  });

  describe('after the end of a test whose page is still there', () => {
    afterEach(() => {
      send('/api/page-still-there');
    });

    it.fails('fails', () => {
      keepFailure();
      render(<Page />);
    });
  });

  it('names the request in each error', () => {
    expect(failures).toEqual([
      expect.stringContaining('GET /api/in-body'),
      expect.stringContaining('GET /api/in-body-after-stub'),
      expect.stringContaining('GET /api/after-plain-test'),
      expect.stringContaining('GET /api/page-still-there'),
    ]);
  });
});

describe('the next test still gets its session', () => {
  describe('after a late session request', () => {
    beforeEach(() => {
      stubFetch();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      void ensureDashboardSession().catch(() => {});
    });

    it('does not fail the test that sends it late', () => {});
  });

  it('resolves its own ensureDashboardSession()', async () => {
    stubFetch();
    await expect(ensureDashboardSession()).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });
});

describe('a request between two tests', () => {
  const received: string[] = [];
  let server: Server;
  let origin = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      received.push(request.url ?? '');
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  describe('sent from an afterAll', () => {
    afterAll(async () => {
      await expect(fetch(`${origin}/between`)).rejects.toThrow('Unexpected network request');
    });

    it('follows a test', () => {});
  });

  it('stays off the network', async () => {
    await new Promise<void>((resolve, reject) => {
      get(`${origin}/own`, (response) => response.resume().on('end', resolve)).on('error', reject);
    });
    expect(received).toEqual(['/own']);
  });
});
