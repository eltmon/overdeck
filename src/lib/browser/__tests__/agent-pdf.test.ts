import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PDF_MAX_BYTES, PDF_TIMEOUT_MS, savePdf } from '../agent-pdf.js';
import { OBSERVE_NOW, agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-11: browser_pdf saves the page to the capture folder.

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'pan-6043-pdf-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

const harness = (pdf: () => Promise<Buffer>, options: { profileId?: string; viewers?: number } = {}) => {
  const pdfSpy = vi.fn(pdf);
  return { ...observeHarness({ ...options, overdeckHome: home, page: { pdf: pdfSpy } }), pdfSpy };
};

describe('savePdf', () => {
  it('writes <tabId>-<now>.pdf in the capture folder with printBackground by default', async () => {
    const h = harness(async () => Buffer.from('%PDF-1.7 fake'));
    const answer = await savePdf(h.rt, agentCaller(), {});
    const expected = path.join(home, 'tmp', 'browser-captures', 'agent-pan-1', `tab-1-${OBSERVE_NOW}.pdf`);
    expect(answer).toEqual({ path: expected, sizeBytes: 13 });
    expect(await readFile(expected, 'utf8')).toBe('%PDF-1.7 fake');
    expect(h.pdfSpy).toHaveBeenCalledWith({ printBackground: true });
    expect(h.tab.control.agentId).toBeNull();
  });

  it('passes landscape, format and printBackground false', async () => {
    const h = harness(async () => Buffer.from('%PDF'));
    await savePdf(h.rt, agentCaller(), { landscape: true, format: 'A4', printBackground: false });
    expect(h.pdfSpy).toHaveBeenCalledWith({ printBackground: false, landscape: true, format: 'A4' });
  });

  it('answers 413 for a PDF over 50 MiB and leaves no file', async () => {
    const h = harness(async () => Buffer.alloc(PDF_MAX_BYTES + 1));
    await expect(savePdf(h.rt, agentCaller(), {})).rejects.toMatchObject({ code: 'browser_result_too_large' });
    await expect(readdir(path.join(home, 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('answers browser_timeout after 45 s', async () => {
    vi.useFakeTimers();
    const h = harness(() => new Promise<Buffer>(() => undefined));
    const saving = savePdf(h.rt, agentCaller(), {});
    const outcome = expect(saving).rejects.toMatchObject({ code: 'browser_timeout' });
    await vi.advanceTimersByTimeAsync(PDF_TIMEOUT_MS);
    await outcome;
  });

  it('works on a watched tab of another profile', async () => {
    const h = harness(async () => Buffer.from('%PDF'), { profileId: 'default', viewers: 1 });
    await expect(savePdf(h.rt, agentCaller(), {})).resolves.toMatchObject({ sizeBytes: 4 });
  });
});

describe('savePdf on a native desktop tab (PAN-6050 WI-28, CP-14.5 fallback)', () => {
  it('answers browser_native_unsupported without printing (ac5)', async () => {
    const h = harness(async () => Buffer.from('%PDF'));
    (h.tab as { render?: string }).render = 'desktop';
    await expect(savePdf(h.rt, agentCaller(), {})).rejects.toMatchObject({
      code: 'browser_native_unsupported',
      message: BROWSER_NATIVE_UNSUPPORTED_COPY.pdf,
    });
    expect(h.pdfSpy).not.toHaveBeenCalled();
  });
});
