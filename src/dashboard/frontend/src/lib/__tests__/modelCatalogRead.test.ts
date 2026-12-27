/** PAN-7440: overlapping pickers share one request per model list, and a save is never hidden by an older one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetModelCatalogReads, readAvailableModels, readHarnessPolicy, readOpenRouterModels } from '../modelCatalogRead';

describe('model catalog reads', () => {
  let answers: Array<{ url: string; resolve: (response: Response) => void; reject: (error: unknown) => void }>;
  beforeEach(() => {
    forgetModelCatalogReads();
    answers = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((resolve, reject) => { answers.push({ url, resolve, reject }); })));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['/api/settings/available-models', readAvailableModels],
    ['/api/settings/openrouter/models', readOpenRouterModels],
  ])('%s: joins a read under way and never reuses an answer', async (url, read) => {
    const both = [read(), read()];
    expect(answers.map((answer) => answer.url)).toEqual([url]);
    answers[0]!.resolve(Response.json({ n: 1 }));
    expect(await Promise.all(both)).toEqual([{ n: 1 }, { n: 1 }]);
    void read();
    expect(answers).toHaveLength(2);
  });

  it('asks the harness policy once for the same models in another order', () => {
    void readHarnessPolicy(['b', 'a', 'b']);
    void readHarnessPolicy(['a', 'b']);
    void readHarnessPolicy(['a', 'c']);
    expect(answers.map((answer) => answer.url)).toEqual(['/api/settings/harness-policy?models=a%2Cb', '/api/settings/harness-policy?models=a%2Cc']);
  });

  it('reads again after a save, although an older read is still under way', async () => {
    const old = readAvailableModels();
    forgetModelCatalogReads();
    const saved = readAvailableModels();
    expect(answers).toHaveLength(2);
    answers[0]!.resolve(Response.json({ saved: false }));
    await old;
    // The end of the old read must not end the join of the new one.
    void readAvailableModels();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve(Response.json({ saved: true }));
    await expect(saved).resolves.toEqual({ saved: true });
  });

  it('rejects for everyone who joined, and reads again after it', async () => {
    const both = [readAvailableModels(), readAvailableModels()];
    answers[0]!.reject(new TypeError('Failed to fetch'));
    for (const read of both) await expect(read).rejects.toThrow('Failed to fetch');
    void readAvailableModels();
    expect(answers).toHaveLength(2);
  });
});
