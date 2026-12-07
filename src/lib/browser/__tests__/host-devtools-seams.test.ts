import { Effect } from 'effect';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { BrowserEngineError } from '../engine.js';
import { BrowserUnavailableError } from '../host-errors.js';
import { makeDevToolsSeams } from '../host-devtools-seams.js';
import type { BrowserContextsPool } from '../server-browser-deps.js';

// PAN-6049 WI-4: the DevTools reader page seam.

function setup(headroom: () => Promise<void>) {
  const order: string[] = [];
  const page = { name: 'reader' } as unknown as Page;
  const scratchPage = vi.fn(async (_options?: { readonly javaScriptEnabled?: boolean }) => {
    order.push('scratchPage');
    return page;
  });
  const pool = { scratchPage } as unknown as BrowserContextsPool;
  const ensureEngine = vi.fn(async (_force: boolean) => {
    order.push('ensureEngine');
    return pool;
  });
  const seams = makeDevToolsSeams({
    ensureEngine,
    headroom: async () => {
      order.push('headroom');
      await headroom();
    },
  });
  return { seams, scratchPage, ensureEngine, order, page };
}

describe('makeDevToolsSeams', () => {
  it('checks headroom before opening a JavaScript-disabled scratch page', async () => {
    const env = setup(async () => undefined);
    const page = await Effect.runPromise(env.seams.devToolsReaderPage);
    expect(page).toBe(env.page);
    expect(env.order).toEqual(['headroom', 'ensureEngine', 'scratchPage']);
    expect(env.ensureEngine).toHaveBeenCalledWith(false);
    expect(env.scratchPage).toHaveBeenCalledWith({ javaScriptEnabled: false });
  });

  it('fails with the engine error and never opens a page when headroom refuses', async () => {
    const env = setup(async () => {
      throw new BrowserEngineError({ ok: false, reason: 'resource_pressure', message: 'memory is under hard pressure', fixCommand: null });
    });
    const error = await Effect.runPromise(Effect.flip(env.seams.devToolsReaderPage));
    expect(error).toBeInstanceOf(BrowserUnavailableError);
    expect(error).toMatchObject({ reason: 'resource_pressure', detail: 'memory is under hard pressure' });
    expect(env.scratchPage).not.toHaveBeenCalled();
    expect(env.ensureEngine).not.toHaveBeenCalled();
  });
});
