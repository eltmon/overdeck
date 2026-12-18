import { Effect } from 'effect';
import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { BrowserEngineError } from '../engine.js';
import { BrowserUnavailableError } from '../host-errors.js';
import { makeDevToolsSeams } from '../host-devtools-seams.js';
import type { BrowserContextsPool } from '../server-browser-deps.js';

// PAN-6049 WI-4: the DevTools reader page seam.

function setup(failure?: BrowserEngineError) {
  const order: string[] = [];
  const page = { name: 'reader' } as unknown as Page;
  const scratchPage = vi.fn(async (_options?: { readonly javaScriptEnabled?: boolean }) => {
    order.push('scratchPage');
    return page;
  });
  const pool = { scratchPage } as unknown as BrowserContextsPool;
  const ensureEngine = vi.fn(async () => {
    order.push('ensureEngine');
    if (failure) throw failure;
    return pool;
  });
  const seams = makeDevToolsSeams({ ensureEngine });
  return { seams, scratchPage, ensureEngine, order, page };
}

describe('makeDevToolsSeams', () => {
  it('opens a JavaScript-disabled scratch page through the engine', async () => {
    const env = setup();
    const page = await Effect.runPromise(env.seams.devToolsReaderPage);
    expect(page).toBe(env.page);
    expect(env.order).toEqual(['ensureEngine', 'scratchPage']);
    expect(env.ensureEngine).toHaveBeenCalledTimes(1);
    expect(env.scratchPage).toHaveBeenCalledWith({ javaScriptEnabled: false });
  });

  it('fails with the engine error and never opens a page when the engine cannot start', async () => {
    const env = setup(
      new BrowserEngineError({ ok: false, reason: 'launch_failed', message: 'Chromium failed to start: boom', fixCommand: null }),
    );
    const error = await Effect.runPromise(Effect.flip(env.seams.devToolsReaderPage));
    expect(error).toBeInstanceOf(BrowserUnavailableError);
    expect(error).toMatchObject({ reason: 'launch_failed', detail: 'Chromium failed to start: boom' });
    expect(env.scratchPage).not.toHaveBeenCalled();
  });
});
