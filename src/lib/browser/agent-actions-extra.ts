/**
 * Overdeck page actions beyond the t3code set (PAN-6042 §5.5, Orca ORCA-21): dblclick, fill,
 * insertText, clear, selectAll, focus, check, uncheck, scrollIntoView, highlight, the raw
 * mouse and wheel actions, `query`, and the `waitFor` extensions (`state`, `load`, URL globs,
 * `fn`). They use the same targets as agent-actions.ts, and every pointer action reports the
 * agent's pointer before input lands.
 */
import type { BrowserAutomationQueryWhat, BrowserAutomationTarget } from '@overdeck/contracts';
import type { CDPSession, Locator, Page } from 'playwright-core';

import { click, DEFAULT_TIMEOUT_MS, waitFor, type ClickInput } from './agent-actions.js';
import { BrowserAgentError, noPointer, scrollIntoView, targetLocator, type PointerReporter } from './agent-refs.js';
import { DOTTED_SCRIPT, MASKED_VALUE, dottedPattern } from './agent-snapshot.js';
import { withoutDataPayload } from './tab-diagnostics.js';

/** Longest `query html` answer (t3code `MAX_EVALUATION_BYTES`). */
export const MAX_HTML_CHARS = 64_000;
export const HIGHLIGHT_MS = 2_000;

interface Step {
  readonly timeoutMs?: number | undefined;
}

/** The element a target names; a point or a missing target is refused. */
export function elementOf(page: Page, target: BrowserAutomationTarget | undefined, action: string): Locator {
  const locator = targetLocator(page, target);
  if (locator === null) throw new BrowserAgentError('bad_request', `${action} needs an element target (ref, selector or find), not a point.`);
  return locator;
}

const timeoutOf = (input: Step) => input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

export const dblclick = (page: Page, input: Omit<ClickInput, 'clickCount'>, pointer: PointerReporter = noPointer) =>
  click(page, { ...input, clickCount: 2 }, pointer);

export const fill = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget; readonly value: string }) => {
  await elementOf(page, input.target, 'fill').fill(input.value, { timeout: timeoutOf(input) });
};

/** Inserts text without key events, into the target or the focused element. */
export const insertText = async (page: Page, input: Step & { readonly target?: BrowserAutomationTarget | undefined; readonly text: string }) => {
  if (input.target !== undefined) await elementOf(page, input.target, 'insertText').focus({ timeout: timeoutOf(input) });
  await page.keyboard.insertText(input.text);
};

export const clear = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await elementOf(page, input.target, 'clear').clear({ timeout: timeoutOf(input) });
};

export const selectAll = async (page: Page, input: Step & { readonly target?: BrowserAutomationTarget | undefined }) => {
  if (input.target !== undefined) await elementOf(page, input.target, 'selectAll').focus({ timeout: timeoutOf(input) });
  await page.keyboard.press('ControlOrMeta+A');
};

export const focus = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await elementOf(page, input.target, 'focus').focus({ timeout: timeoutOf(input) });
};

export const check = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await elementOf(page, input.target, 'check').check({ timeout: timeoutOf(input) });
};

export const uncheck = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await elementOf(page, input.target, 'uncheck').uncheck({ timeout: timeoutOf(input) });
};

export const scrollTargetIntoView = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await scrollIntoView(elementOf(page, input.target, 'scrollIntoView'), timeoutOf(input));
};

/** Outlines the target for 2 s so a person watching sees what the agent means. */
export const highlight = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }) => {
  await elementOf(page, input.target, 'highlight').evaluate(
    (element, ms) => {
      const style = (element as unknown as { style: { outline: string; outlineOffset: string } }).style;
      const previous = { outline: style.outline, outlineOffset: style.outlineOffset };
      style.outline = '3px solid #3b82f6';
      style.outlineOffset = '2px';
      setTimeout(() => {
        style.outline = previous.outline;
        style.outlineOffset = previous.outlineOffset;
      }, ms);
    },
    HIGHLIGHT_MS,
    { timeout: timeoutOf(input) },
  );
};

type Point = { readonly x: number; readonly y: number };
type MouseButton = 'left' | 'right' | 'middle';

export const mouseMove = async (page: Page, input: { readonly target: Point }, pointer: PointerReporter = noPointer) => {
  await pointer(input.target, 'move');
  await page.mouse.move(input.target.x, input.target.y);
};

export const mouseDown = async (
  page: Page,
  input: { readonly target: Point; readonly button?: MouseButton | undefined },
  pointer: PointerReporter = noPointer,
) => {
  await pointer(input.target, 'click');
  await page.mouse.move(input.target.x, input.target.y);
  await page.mouse.down({ button: input.button ?? 'left' });
};

export const mouseUp = async (
  page: Page,
  input: { readonly target: Point; readonly button?: MouseButton | undefined },
  pointer: PointerReporter = noPointer,
) => {
  await pointer(input.target, 'move');
  await page.mouse.move(input.target.x, input.target.y);
  await page.mouse.up({ button: input.button ?? 'left' });
};

export const wheel = async (
  page: Page,
  input: { readonly target: Point; readonly deltaX?: number | undefined; readonly deltaY?: number | undefined },
  pointer: PointerReporter = noPointer,
) => {
  await pointer(input.target, 'move');
  await page.mouse.move(input.target.x, input.target.y);
  await page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? 0);
};

// ── query ─────────────────────────────────────────────────────────────────

/** The page's password and CSS-masked values, read in an isolated world the page cannot spoof. */
async function maskedValues(cdp: CDPSession): Promise<string[]> {
  const { frameTree } = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const { executionContextId } = (await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'overdeck-agent',
  })) as { executionContextId: number };
  const { result } = (await cdp.send('Runtime.evaluate', {
    contextId: executionContextId,
    expression: DOTTED_SCRIPT,
    returnByValue: true,
  })) as { result: { value: unknown } };
  return Array.isArray(result.value) ? (result.value as string[]) : [];
}

async function maskText(cdp: CDPSession, text: string): Promise<string> {
  const pattern = dottedPattern(await maskedValues(cdp));
  return pattern ? text.replace(pattern, MASKED_VALUE) : text;
}

/** Answers one question about the page or an element. Text answers never hold a password value. */
export async function query(
  page: Page,
  cdp: CDPSession,
  input: Step & { readonly what: BrowserAutomationQueryWhat; readonly target?: BrowserAutomationTarget | undefined },
): Promise<unknown> {
  const timeout = timeoutOf(input);
  if (input.what === 'url') return withoutDataPayload(page.url());
  if (input.what === 'title') return page.title();
  const locator = elementOf(page, input.target, `query ${input.what}`);
  switch (input.what) {
    case 'text':
      return maskText(cdp, await locator.innerText({ timeout }));
    case 'html': {
      const html = await locator.evaluate((element, mask) => {
        const clone = (element as unknown as { cloneNode(deep: boolean): { outerHTML: string; querySelectorAll(s: string): ArrayLike<{ setAttribute(n: string, v: string): void }>; matches?(s: string): boolean; setAttribute(n: string, v: string): void } }).cloneNode(true);
        const selector = 'input[type=password]';
        if (clone.matches?.(selector)) clone.setAttribute('value', mask);
        for (const field of Array.from(clone.querySelectorAll(selector))) field.setAttribute('value', mask);
        return clone.outerHTML;
      }, MASKED_VALUE, { timeout });
      return (await maskText(cdp, html)).slice(0, MAX_HTML_CHARS);
    }
    case 'value': {
      const value = await locator.evaluate(
        (element, mask) => {
          const field = element as unknown as { type?: string; value?: unknown };
          return field.type === 'password' ? mask : typeof field.value === 'string' ? field.value : null;
        },
        MASKED_VALUE,
        { timeout },
      );
      return typeof value === 'string' ? maskText(cdp, value) : value;
    }
    case 'count':
      return locator.count();
    case 'box':
      return locator.boundingBox({ timeout });
    case 'visible':
      return locator.isVisible();
    case 'enabled':
      return locator.isEnabled({ timeout });
    case 'checked':
      return locator.isChecked({ timeout });
  }
}

// ── waitFor extensions ───────────────────────────────────────────────────

/** A URL glob: `**` matches anything, `*` anything but `/`, `?` one character. */
export function urlGlob(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '*' && glob[i + 1] === '*') {
      source += '.*';
      i++;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '.';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export interface WaitConditions {
  readonly target?: BrowserAutomationTarget | undefined;
  readonly state?: 'visible' | 'hidden' | undefined;
  readonly text?: string | undefined;
  readonly url?: string | undefined;
  readonly load?: 'load' | 'domcontentloaded' | 'networkidle' | undefined;
  readonly fn?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** `browser_wait`: polls every condition until all hold. `fn` runs page script; callers gate it (D-5, D-9). */
export async function waitForConditions(page: Page, input: WaitConditions): Promise<void> {
  const extraChecks: Array<() => Promise<boolean>> = [];
  let target = input.target;
  if (input.state !== undefined && target !== undefined) {
    const locator = elementOf(page, target, 'wait state');
    const visible = input.state === 'visible';
    extraChecks.push(async () => (await locator.isVisible().catch(() => false)) === visible);
    // `hidden` must not also require the element to exist.
    target = undefined;
  }
  if (input.url !== undefined) {
    const url = input.url;
    if (url.includes('*')) {
      const pattern = urlGlob(url);
      extraChecks.push(async () => pattern.test(page.url()));
    } else {
      extraChecks.push(async () => page.url().includes(url));
    }
  }
  if (input.load !== undefined) {
    let loaded = false;
    const state = input.load;
    const pending = page.waitForLoadState(state, { timeout: timeoutOf(input) }).then(
      () => {
        loaded = true;
      },
      () => undefined,
    );
    void pending;
    extraChecks.push(async () => loaded);
  }
  if (input.fn !== undefined) {
    const expression = `(async () => !!(${input.fn}))()`;
    extraChecks.push(() =>
      page
        .evaluate(expression)
        .then((value) => value === true)
        .catch(() => false),
    );
  }
  await waitFor(page, { target, text: input.text, timeoutMs: input.timeoutMs, extraChecks });
}
