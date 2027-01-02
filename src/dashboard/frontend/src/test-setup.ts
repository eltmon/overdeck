import '@testing-library/jest-dom';
import { afterEach, beforeEach, expect, TestRunner, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { FetchBackedXhr } from './test-utils/fetchBackedXhr';

// PAN-7160: uploads use XMLHttpRequest. Send them through fetch, so fetch stubs
// and the unexpected-request guard below cover them.
globalThis.XMLHttpRequest = FetchBackedXhr as unknown as typeof XMLHttpRequest;

// PAN-2937: the menu-open store is global — reset between tests so menus from
// one test can't leak into the next.
beforeEach(async () => {
  const { useMenuOpen } = await import('./lib/menuOpenState');
  useMenuOpen.setState({ openMenuKey: null });
});

// PAN-8539: a request without a stub is refused, and the real fetch is never given back. It also fails its test unless
// it is late: it starts after the test body, and the test then had its own stub or has since removed its page; or it
// starts after the guard's own afterEach. A slow machine sends such requests after a good test.
let unexpectedRequests: string[] = [];
let guardedFetch: typeof fetch | undefined;
let bodyEnd: { hadOwnStub: boolean } | undefined;
let guardDone = false;
let hadPage = false;

const notePage = (records: MutationRecord[]) => {
  if (records.some((record) => record.addedNodes.length > 0)) hadPage = true;
};
const pageObserver = new MutationObserver(notePage);
const isLate = () => guardDone
  || (bodyEnd !== undefined && (bodyEnd.hadOwnStub || (hadPage && !document.body.hasChildNodes())));

const refuse: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (!isLate()) unexpectedRequests.push(`${method} ${url}`);
  throw new Error(`Unexpected network request: ${method} ${url}`);
};
globalThis.fetch = refuse;

// Runs as the first afterEach hook of a test. A nested test calls it again for each outer suite; by then the test's
// hooks have removed the stub, so only the first call counts.
const onBodyEnd = () => {
  if (bodyEnd) return;
  notePage(pageObserver.takeRecords());
  const current = globalThis.fetch;
  const isGuard = current === refuse || (vi.isMockFunction(current) && current.getMockImplementation() === refuse);
  bodyEnd = { hadOwnStub: !isGuard };
};
const suitesWithBodyEndHook = new WeakSet<object>();

beforeEach(({ task }) => {
  unexpectedRequests = [];
  bodyEnd = undefined;
  guardDone = false;
  hadPage = false;
  // Hooks of a suite run last-registered first, so a hook added now runs before all others of the test's suite.
  const suite = task.suite ?? task.file;
  if (!suitesWithBodyEndHook.has(suite)) {
    suitesWithBodyEndHook.add(suite);
    TestRunner.getSuiteHooks(suite).afterEach.push(onBodyEnd);
  }
  pageObserver.disconnect();
  pageObserver.observe(document.body, { childList: true });
  if (globalThis.fetch !== refuse) return;

  guardedFetch = vi.fn<typeof fetch>(refuse);
  globalThis.fetch = guardedFetch;
});

afterEach(() => {
  guardDone = true;
  pageObserver.disconnect();
  if (globalThis.fetch === guardedFetch) globalThis.fetch = refuse;
  guardedFetch = undefined;
  expect(unexpectedRequests).toEqual([]);
});

// Install DOM API fallbacks only when the test environment does not provide them.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = () => {};
}

if (typeof window.prompt !== 'function') {
  window.prompt = () => null;
}

// happy-dom does not implement window.confirm.
if (typeof window.confirm !== 'function') {
  window.confirm = () => false;
}

// PAN-7804: happy-dom 21 has Element.animate, and its Animation.cancel() rejects `finished`
// without a handler, which no browser reports. Tests run without it, as with version 20.
if (typeof Element !== 'undefined') {
  delete (Element.prototype as Partial<Element>).animate;
}

// Several components rely on ResizeObserver (MessagesTimeline, XTerminal,
// GodView), so install a no-op fallback when the environment lacks it.
class ResizeObserverMock implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).ResizeObserver = ResizeObserverMock;
}

// xterm.js calls window.matchMedia(...).addListener() in a setTimeout that can
// fire after per-test mocks are cleaned up.
if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// Prevent xterm from mounting in DOM test environments — neither happy-dom nor
// jsdom supports canvas or the deprecated MediaQueryList.addListener API.
// Tests only check React UI elements (settings panel etc), not terminal content.
// (The canvas getContext stub lives in ./canvas-setup.ts, which loads first so
// it is in place before the @xterm/xterm import above probes canvas.)
Terminal.prototype.open = () => {};

