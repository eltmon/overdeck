// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): snapshot refs and element targets for agent
// browser control. Ported: `pageRefs`, `refNamespace`, `nextRefGeneration`, `invalidateRefs`,
// `refsFor`, `targetLocator`, `PointerReporter`, `noPointer`, `scrollIntoView` and
// `targetPoint`. Adaptations: a ref is `<generation>-<native>` (t3code prefixes `t3-`), and an
// agent may pass it with or without `aria-ref=`; the target is Overdeck's
// `BrowserAutomationTarget` union, which adds semantic `find` targets (Playwright `getBy*`)
// and `xpath=` selectors; t3code's `ServerBrowserOperationError` tags become the PRD D-24
// error codes of `BrowserAgentError`.
import { randomUUID } from 'node:crypto';

import type { BrowserAgentErrorCode, BrowserAutomationTarget } from '@overdeck/contracts';
import type { Locator, Page } from 'playwright-core';

/** An agent browser operation's failure: a PRD D-24 code, the message for the agent, optional detail. */
export class BrowserAgentError extends Error {
  readonly _tag = 'BrowserAgentError';
  constructor(
    readonly code: BrowserAgentErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BrowserAgentError';
  }
}

export const STALE_REF_MESSAGE = 'That ref is from an old snapshot. Take a new snapshot.';

interface PageRefs {
  generation: string;
  /** Overdeck ref → Playwright's native ref (`e5`, `f1e5`). */
  readonly refs: Map<string, string>;
}

const pageRefs = new WeakMap<Page, PageRefs>();
// A compact runtime namespace prevents old refs from aliasing after a server restart.
const refNamespace = randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}${(++snapshotSequence).toString(36)}`;

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

/** The page's ref state; navigation and a detached frame revoke its refs. */
export const refsFor = (page: Page): PageRefs => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), refs: new Map<string, string>() };
    pageRefs.set(page, state);
    page.on('framenavigated', () => invalidateRefs(page));
    page.on('framedetached', () => invalidateRefs(page));
  }
  return state;
};

/** Rewrites a tree's native refs to this generation's refs and records them. */
export const issueRefs = (state: PageRefs, generation: string, tree: string) =>
  tree.replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
    const ref = `${generation}-${nativeRef}`;
    state.refs.set(ref, nativeRef);
    return `[ref=${ref}]`;
  });

const stripAriaRef = (ref: string) => ref.trim().replace(/^aria-ref\s*=\s*/, '');

/** The element a target names, or null for a point target. A ref from an older snapshot fails. */
export const targetLocator = (page: Page, target: BrowserAutomationTarget | undefined): Locator | null => {
  if (target === undefined || 'x' in target) return null;
  if ('ref' in target) {
    const nativeRef = pageRefs.get(page)?.refs.get(stripAriaRef(target.ref));
    if (nativeRef === undefined) throw new BrowserAgentError('browser_stale_ref', STALE_REF_MESSAGE, { staleRef: true });
    return page.locator(`aria-ref=${nativeRef}`);
  }
  if ('selector' in target) {
    const selector = target.selector;
    const engines = selector.replace(/\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, ' ');
    // A raw aria-ref selector would bypass the generation check.
    if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) return targetLocator(page, { ref: selector });
    // Playwright's strict locators reject ambiguous controls rather than acting on row one.
    return page.locator(selector);
  }
  const { by, value, name, exact } = target.find;
  const options = exact === undefined ? {} : { exact };
  switch (by) {
    case 'role':
      return page.getByRole(value as Parameters<Page['getByRole']>[0], {
        ...options,
        ...(name === undefined ? {} : { name }),
      });
    case 'text':
      return page.getByText(value, options);
    case 'label':
      return page.getByLabel(value, options);
    case 'placeholder':
      return page.getByPlaceholder(value, options);
    case 'alt':
      return page.getByAltText(value, options);
    case 'title':
      return page.getByTitle(value, options);
    case 'testid':
      return page.getByTestId(value);
  }
};

/** Tells viewers where the agent's pointer is about to act, in page CSS px (t3code `pointer`). */
export type PointerReporter = (point: { readonly x: number; readonly y: number }, phase: 'move' | 'click') => Promise<void>;
export const noPointer: PointerReporter = async () => {};

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

export const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

/** The point an action lands on: the target's centre after scrolling it into view, or the given point. */
export const targetPoint = async (
  page: Page,
  locator: Locator | null,
  point: { readonly x?: number | undefined; readonly y?: number | undefined },
  timeout: () => number,
) => {
  if (locator === null) return { x: point.x ?? 0, y: point.y ?? 0 };
  await scrollIntoView(locator, timeout());
  const box = await locator.boundingBox({ timeout: timeout() });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};
