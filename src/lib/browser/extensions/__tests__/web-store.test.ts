import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { BrowserExtensionError } from '../errors.js';
import {
  checkWebStoreUpdate,
  chromeWebStoreCrxUrl,
  chromeWebStoreUpdateCheckUrl,
  compareExtensionVersions,
  downloadWebStoreCrx,
  fetchWebStoreCrxBytes,
  isAllowedCrxDownloadUrl,
  parseUpdateCheckXml,
  type WebStoreFetcher,
  WEB_STORE_UPDATE_CHECK_TIMEOUT_MS,
} from '../web-store.js';

// PAN-6048 WI-6: the Chrome Web Store client, with a fake fetch.

const ID = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const ENGINE = '153.0.8010.12';
const CODEBASE = 'https://clients2.googleusercontent.com/crx/blobs/abc/extension_2_0.crx';
const BYTES = Buffer.from('Cr24 pretend package bytes');
const SHA = createHash('sha256').update(BYTES).digest('hex');

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

/** Answers each request with the next response, recording the URLs it was asked for. */
function fakeFetch(...responses: Response[]): WebStoreFetcher & { urls: string[] } {
  const urls: string[] = [];
  const fetcher = vi.fn(async (url: string) => {
    urls.push(url);
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next;
  });
  return Object.assign(fetcher, { urls });
}

async function failureOf(promise: Promise<unknown>): Promise<BrowserExtensionError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(BrowserExtensionError);
  return error as BrowserExtensionError;
}

const updateXml = (updatecheck: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0" server="prod">` +
  `<daystart elapsed_days="7000" elapsed_seconds="100"/><app appid="${ID}" cohort="1::" status="ok">${updatecheck}</app></gupdate>`;

describe('Web Store URLs', () => {
  it('builds the on-demand download and update-check URLs', () => {
    expect(chromeWebStoreCrxUrl(ID, ENGINE)).toBe(
      `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=153.0.8010.12&acceptformat=crx2,crx3&x=id%3D${ID}%26installsource%3Dondemand%26uc`,
    );
    expect(chromeWebStoreUpdateCheckUrl(ID, '1.0', ENGINE)).toBe(
      `https://clients2.google.com/service/update2/crx?response=updatecheck&prodversion=153.0.8010.12&acceptformat=crx3&x=id%3D${ID}%26v%3D1.0%26uc`,
    );
  });

  it('allows https Google hosts only', () => {
    expect(isAllowedCrxDownloadUrl(CODEBASE)).toBe(true);
    expect(isAllowedCrxDownloadUrl('http://clients2.googleusercontent.com/x.crx')).toBe(false);
    expect(isAllowedCrxDownloadUrl('https://googleusercontent.com.evil.test/x.crx')).toBe(false);
    expect(isAllowedCrxDownloadUrl('https://clients2.google.com:444/x.crx')).toBe(false);
  });
});

describe('fetchWebStoreCrxBytes', () => {
  it('follows a redirect to Google and returns the bytes', async () => {
    const fetcher = fakeFetch(redirect(CODEBASE), new Response(BYTES));
    const bytes = await fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, fetcher });
    expect(Buffer.compare(bytes, BYTES)).toBe(0);
    expect(fetcher.urls[0]).toContain('installsource%3Dondemand');
    expect(fetcher.urls[1]).toBe(CODEBASE);
  });

  it('accepts a body that matches the answer sha256 and refuses one that does not with download_failed', async () => {
    await expect(fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, url: CODEBASE, sha256: SHA, fetcher: fakeFetch(new Response(BYTES)) })).resolves.toEqual(
      BYTES,
    );
    const error = await failureOf(
      fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, url: CODEBASE, sha256: 'a'.repeat(64), fetcher: fakeFetch(new Response(BYTES)) }),
    );
    expect(error.code).toBe('download_failed');
  });

  it('refuses a redirect away from Google, an error status and an oversized declared body', async () => {
    expect((await failureOf(fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, fetcher: fakeFetch(redirect('https://evil.test/x.crx')) }))).code).toBe(
      'download_failed',
    );
    expect((await failureOf(fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, fetcher: fakeFetch(new Response('no', { status: 404 })) }))).code).toBe(
      'download_failed',
    );
    const huge = new Response('x', { headers: { 'content-length': String(300 * 1024 * 1024) } });
    expect((await failureOf(fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, fetcher: fakeFetch(huge) }))).code).toBe('download_failed');
  });

  it('reports a network failure as store_unavailable', async () => {
    const fetcher: WebStoreFetcher = async () => {
      throw new TypeError('fetch failed');
    };
    expect((await failureOf(fetchWebStoreCrxBytes(ID, { engineVersion: ENGINE, fetcher }))).code).toBe('store_unavailable');
  });
});

describe('downloadWebStoreCrx', () => {
  it('verifies the bytes, so a package that is not a CRX is refused', async () => {
    const error = await failureOf(downloadWebStoreCrx(ID, { engineVersion: ENGINE, fetcher: fakeFetch(new Response(BYTES)) }));
    expect(error.code).toBe('crx_invalid');
  });
});

describe('update check', () => {
  it('reads version, codebase and sha256 from an ok answer', () => {
    const xml = updateXml(
      `<updatecheck codebase="${CODEBASE}?a=1&amp;b=2" fp="1.x" hash_sha256="${SHA.toUpperCase()}" protected="0" size="27" status="ok" version="2.0"/>`,
    );
    expect(parseUpdateCheckXml(xml, ID)).toEqual({ version: '2.0', codebase: `${CODEBASE}?a=1&b=2`, sha256: SHA });
  });

  it('returns null for noupdate, another extension and a malformed answer', () => {
    expect(parseUpdateCheckXml(updateXml('<updatecheck status="noupdate"/>'), ID)).toBeNull();
    expect(parseUpdateCheckXml(updateXml(`<updatecheck codebase="${CODEBASE}" status="ok" version="2.0"/>`), 'a'.repeat(32))).toBeNull();
    expect(parseUpdateCheckXml('not xml', ID)).toBeNull();
  });

  it('checkWebStoreUpdate returns a newer version from a Google codebase only', async () => {
    const ok = updateXml(`<updatecheck codebase="${CODEBASE}" hash_sha256="${SHA}" status="ok" version="2.0"/>`);
    const fetcher = fakeFetch(new Response(ok));
    expect(await checkWebStoreUpdate(ID, '1.0', { engineVersion: ENGINE, fetcher })).toEqual({ version: '2.0', codebase: CODEBASE, sha256: SHA });
    expect(fetcher.urls[0]).toBe(chromeWebStoreUpdateCheckUrl(ID, '1.0', ENGINE));
    expect(await checkWebStoreUpdate(ID, '2.0', { engineVersion: ENGINE, fetcher: fakeFetch(new Response(ok)) })).toBeNull();
    const foreign = updateXml('<updatecheck codebase="https://evil.test/x.crx" status="ok" version="3.0"/>');
    expect(await checkWebStoreUpdate(ID, '1.0', { engineVersion: ENGINE, fetcher: fakeFetch(new Response(foreign)) })).toBeNull();
  });

  it('compares Chrome versions numerically', () => {
    expect(compareExtensionVersions('1.10', '1.9')).toBe(1);
    expect(compareExtensionVersions('1.0', '1')).toBe(0);
    expect(compareExtensionVersions('1.0.0.1', '1.0.1')).toBe(-1);
  });
});

describe('stalled store requests (PAN-6048 review)', () => {
  it('gives up on an update check that never answers, so later checks are not blocked', async () => {
    vi.useFakeTimers();
    try {
      const fetcher: WebStoreFetcher = (_url, init) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      const check = checkWebStoreUpdate(ID, '1.0', { engineVersion: '153.0.0.0', fetcher });
      const settled = expect(check).rejects.toMatchObject({ code: 'store_unavailable' });
      await vi.advanceTimersByTimeAsync(WEB_STORE_UPDATE_CHECK_TIMEOUT_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});
