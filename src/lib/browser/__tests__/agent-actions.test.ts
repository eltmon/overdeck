import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CDPSession, Page } from 'playwright-core';

import { click, drag, evaluate, hover, toOperationError } from '../agent-actions.js';
import { dblclick, fill, insertText, mouseDown, query, selectAll, urlGlob, waitForConditions, wheel } from '../agent-actions-extra.js';
import { BrowserAgentError } from '../agent-refs.js';
import { MASKED_VALUE } from '../agent-snapshot.js';
import { BrowserControlInterrupted } from '../session-control.js';

// PAN-6042 WI-8: agent page actions against a fake Playwright page; the pointer is reported before input.

function fakePage(options: { dotted?: string[]; url?: string; fieldType?: string; fieldValue?: string } = {}) {
  const calls: string[] = [];
  const record = (name: string) => vi.fn(async (..._args: unknown[]) => {
    calls.push(name);
  });
  const locator = {
    scrollIntoViewIfNeeded: record('scrollIntoView'),
    boundingBox: vi.fn(async () => ({ x: 10, y: 20, width: 100, height: 40 })),
    click: record('locator.click'),
    hover: record('locator.hover'),
    fill: record('locator.fill'),
    focus: record('locator.focus'),
    dragTo: record('locator.dragTo'),
    count: vi.fn(async () => 1),
    evaluate: vi.fn(async (fn: (element: unknown, arg: unknown) => unknown, arg: unknown) =>
      fn({ type: options.fieldType ?? 'text', value: options.fieldValue ?? '' }, arg),
    ),
    innerText: vi.fn(async () => `secret is ${options.fieldValue ?? ''}`),
    isVisible: vi.fn(async () => true),
  };
  const page = {
    locator: vi.fn(() => locator),
    getByRole: vi.fn(() => locator),
    once: vi.fn(),
    off: vi.fn(),
    on: vi.fn(),
    url: vi.fn(() => options.url ?? 'https://example.com/a'),
    title: vi.fn(async () => 'Title'),
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: vi.fn(async () => true),
    waitForLoadState: vi.fn(async () => undefined),
    mouse: {
      click: record('mouse.click'),
      move: record('mouse.move'),
      down: record('mouse.down'),
      up: record('mouse.up'),
      wheel: record('mouse.wheel'),
    },
    keyboard: { insertText: record('keyboard.insertText'), press: vi.fn(async (key: string) => calls.push(`press ${key}`)), type: record('keyboard.type') },
  };
  const cdp = {
    send: vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: options.dotted ?? [] } };
      return {};
    }),
  };
  const pointer = vi.fn(async (_point: { x: number; y: number }, phase: string) => {
    calls.push(`pointer ${phase}`);
  });
  return { page: page as unknown as Page, cdp: cdp as unknown as CDPSession, raw: page, locator, calls, pointer };
}

const selector = { selector: '#go' };

afterEach(() => {
  vi.useRealTimers();
});

describe('pointer actions report the pointer before input', () => {
  it('click, hover, drag, mouseDown, wheel and dblclick', async () => {
    const fake = fakePage();
    await click(fake.page, { target: selector }, fake.pointer);
    expect(fake.calls).toEqual(['scrollIntoView', 'pointer click', 'locator.click']);
    expect(fake.pointer).toHaveBeenCalledWith({ x: 60, y: 40 }, 'click');

    fake.calls.length = 0;
    await hover(fake.page, { target: selector }, fake.pointer);
    expect(fake.calls).toEqual(['scrollIntoView', 'pointer move', 'locator.hover']);

    fake.calls.length = 0;
    await drag(fake.page, { source: selector, target: { selector: '#drop' } }, fake.pointer);
    expect(fake.calls.indexOf('pointer move')).toBeLessThan(fake.calls.indexOf('locator.dragTo'));

    fake.calls.length = 0;
    await mouseDown(fake.page, { target: { x: 5, y: 6 } }, fake.pointer);
    expect(fake.calls).toEqual(['pointer click', 'mouse.move', 'mouse.down']);

    fake.calls.length = 0;
    await wheel(fake.page, { target: { x: 5, y: 6 }, deltaY: 300 }, fake.pointer);
    expect(fake.calls).toEqual(['pointer move', 'mouse.move', 'mouse.wheel']);

    fake.calls.length = 0;
    await dblclick(fake.page, { target: selector }, fake.pointer);
    expect(fake.calls).toEqual(['scrollIntoView', 'pointer click', 'locator.click']);
    expect(fake.locator.click).toHaveBeenLastCalledWith(expect.objectContaining({ clickCount: 2 }));
  });

  it('clicks a point with the mouse after reporting it', async () => {
    const fake = fakePage();
    await click(fake.page, { target: { x: 7, y: 8 } }, fake.pointer);
    expect(fake.calls).toEqual(['pointer click', 'mouse.click']);
    expect(fake.raw.mouse.click).toHaveBeenCalledWith(7, 8, { button: 'left', clickCount: 1 });
  });
});

describe('text actions', () => {
  it('fill, insertText and selectAll use locator.fill, keyboard.insertText and ControlOrMeta+A', async () => {
    const fake = fakePage();
    await fill(fake.page, { target: selector, value: 'query' });
    expect(fake.locator.fill).toHaveBeenCalledWith('query', expect.objectContaining({ timeout: 15_000 }));
    await insertText(fake.page, { text: 'pasted' });
    expect(fake.raw.keyboard.insertText).toHaveBeenCalledWith('pasted');
    await selectAll(fake.page, { target: selector });
    expect(fake.calls.slice(-2)).toEqual(['locator.focus', 'press ControlOrMeta+A']);
  });

  it('refuses a point target for an element action', async () => {
    const fake = fakePage();
    await expect(fill(fake.page, { target: { x: 1, y: 2 }, value: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('evaluate', () => {
  const cdpReturning = (value: unknown) =>
    ({ send: vi.fn(async () => ({ result: { value } })) }) as unknown as CDPSession;

  it('rejects a result over 64 000 bytes with browser_result_too_large', async () => {
    const failure = evaluate(cdpReturning('x'.repeat(64_001)), { expression: 'big' }, 1_000);
    await expect(failure).rejects.toBeInstanceOf(BrowserAgentError);
    await expect(failure).rejects.toMatchObject({ code: 'browser_result_too_large' });
  });

  it('returns a value within the limit', async () => {
    await expect(evaluate(cdpReturning({ ok: 1 }), { expression: 'x' }, 1_000)).resolves.toEqual({ ok: 1 });
  });

  it('stops an expression that runs past its timeout', async () => {
    vi.useFakeTimers();
    const send = vi.fn((method: string) => (method === 'Runtime.evaluate' ? new Promise(() => {}) : Promise.resolve({})));
    const failure = evaluate({ send } as unknown as CDPSession, { expression: 'while(1){}' }, 500);
    const caught = failure.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(await caught).toMatchObject({ code: 'browser_timeout' });
    expect(send).toHaveBeenCalledWith('Runtime.terminateExecution');
  });
});

describe('query', () => {
  it('answers the mask for a password input, never its value', async () => {
    const fake = fakePage({ fieldType: 'password', fieldValue: 'hunter2', dotted: ['hunter2'] });
    await expect(query(fake.page, fake.cdp, { what: 'value', target: selector })).resolves.toBe(MASKED_VALUE);
  });

  it('masks a password value inside text answers', async () => {
    const fake = fakePage({ fieldValue: 'hunter2', dotted: ['hunter2'] });
    await expect(query(fake.page, fake.cdp, { what: 'text', target: selector })).resolves.toBe(`secret is ${MASKED_VALUE}`);
  });

  it('answers url and title without a target, and refuses a missing target for text', async () => {
    const fake = fakePage({ url: 'data:text/html;base64,AAAA' });
    await expect(query(fake.page, fake.cdp, { what: 'url' })).resolves.toBe('data:text/html,…');
    await expect(query(fake.page, fake.cdp, { what: 'title' })).resolves.toBe('Title');
    await expect(query(fake.page, fake.cdp, { what: 'count', target: selector })).resolves.toBe(1);
    await expect(query(fake.page, fake.cdp, { what: 'text' })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('waitForConditions', () => {
  it('matches a URL glob and a substring', async () => {
    expect(urlGlob('**/done').test('https://example.com/a/done')).toBe(true);
    expect(urlGlob('https://example.com/*/done').test('https://example.com/a/b/done')).toBe(false);
    const fake = fakePage({ url: 'https://example.com/a/done' });
    await expect(waitForConditions(fake.page, { url: '**/done', timeoutMs: 1_000 })).resolves.toBeUndefined();
    await expect(waitForConditions(fake.page, { url: '/a/', timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('waits for the load state, a visible target and a truthy fn', async () => {
    const fake = fakePage();
    await waitForConditions(fake.page, { load: 'networkidle', target: selector, state: 'visible', fn: 'window.ready', timeoutMs: 1_000 });
    expect(fake.raw.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: 1_000 });
    expect(fake.locator.isVisible).toHaveBeenCalled();
    expect(fake.raw.evaluate).toHaveBeenCalledWith('(async () => !!(window.ready))()');
  });

  it('times out when a condition never holds', async () => {
    vi.useFakeTimers();
    const fake = fakePage({ url: 'https://example.com/a' });
    const failure = waitForConditions(fake.page, { url: '**/never', timeoutMs: 300 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300);
    expect(await failure).toMatchObject({ code: 'browser_timeout' });
  });
});

describe('toOperationError', () => {
  it('maps control changes, timeouts and selector errors to their codes', () => {
    expect(toOperationError(new BrowserControlInterrupted({ reason: 'humanControl' }))).toMatchObject({ code: 'browser_interrupted' });
    const timeout = Object.assign(new Error('locator.click: Timeout 50ms exceeded.\n  - element is not visible'), { name: 'TimeoutError' });
    expect(toOperationError(timeout)).toMatchObject({
      code: 'browser_timeout',
      message: 'locator.click: Timeout 50ms exceeded. Playwright last saw: element is not visible.',
    });
    expect(toOperationError(new Error('Unexpected token "<" while parsing selector'))).toMatchObject({ code: 'bad_request' });
    expect(toOperationError(new Error('Element is not attached'))).toMatchObject({ code: 'browser_element_not_interactable' });
  });
});
