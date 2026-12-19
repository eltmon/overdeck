import { describe, expect, it } from 'vitest';

import type { Env } from '../../../../services/links/src/index.ts';
import { handle } from '../../../../services/links/src/index.ts';
import { NOT_FOUND_CSP, PAGE_CSP } from '../../../../services/links/src/pages.ts';

const BASE_URL = 'https://links.test';

/** A fake ASSETS binding: serves /links.js, 404s everything else, like the real Worker assets binding. */
function fakeAssets(): Env['ASSETS'] {
  return {
    fetch: async (req: Request) =>
      new URL(req.url).pathname === '/links.js' ? new Response('/*js*/') : new Response('', { status: 404 }),
  };
}

function get(path: string, init: RequestInit = {}): Promise<Response> {
  return handle(new Request(BASE_URL + path, init), { ASSETS: fakeAssets() });
}

describe('GET /open', () => {
  it('serves the open page with the full header set', async () => {
    const res = await get('/open');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(res.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    const body = await res.text();
    expect(body).toContain('data-page="open"');
    expect(body).toContain('id="origin-form"');
    expect(body).toContain('id="forward-link"');
    expect(body).toContain('id="choose-desktop"');
    expect(body).toContain('id="desktop"');
    expect(body).toContain('id="desktop-link"');
    expect(body).toContain('<script src="/links.js" defer></script>');
  });

  it('never reflects request data into the body', async () => {
    const res = await get('/open?repo=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    const body = await res.text();
    expect(body).not.toContain('alert(1)');
    expect(body).not.toContain('%3Cscript');
  });
});

describe('GET /', () => {
  it('serves the home page', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('data-page="home"');
    expect(body).toContain('id="forget"');
    expect(body).toContain('id="use-desktop"');
  });
});

describe('GET /links.js', () => {
  it('serves the bundle with the js content type', async () => {
    const res = await get('/links.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(await res.text()).toBe('/*js*/');
  });

  it('404s when there is no ASSETS binding', async () => {
    const res = await handle(new Request(BASE_URL + '/links.js'), {});
    expect(res.status).toBe(404);
  });
});

describe('GET /healthz', () => {
  it('reports ok', async () => {
    const res = await get('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('HEAD /open', () => {
  it('is treated as GET', async () => {
    const res = await get('/open', { method: 'HEAD' });
    expect(res.status).toBe(200);
  });
});

describe('method and path guards', () => {
  it('405s a non-GET on a known path, with Allow', async () => {
    const res = await get('/open', { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET, HEAD');
  });

  it('404s an unknown path, with the not-found CSP and no script tag', async () => {
    const res = await get('/nope');
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Security-Policy')).toBe(NOT_FOUND_CSP);
    const body = await res.text();
    expect(body).not.toContain('<script');
  });
});
