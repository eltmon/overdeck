// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): the page actions of `browser_act` and
// `browser_evaluate` / `browser_wait`. Ported: `toOperationError`, `withActionabilityReason`,
// `click`, `namedTargetTimeout`, `clickTarget`, `focusTextTarget`, `pageAnswer`,
// `valueOnlyInput`, `typeKeys`, `type`, `hover`, `select`, `drag`, `setInputFiles`, `press`,
// `scroll`, `stopUnresponsiveScript`, `evaluate` and `waitFor` with their constants.
// Adaptations: targets are Overdeck's `BrowserAutomationTarget` (agent-refs.ts) and drag's
// `source` / `target` are both targets; errors are `BrowserAgentError` with the PRD D-24 codes
// (a generic action failure is `browser_element_not_interactable`, a page exception in evaluate
// is `bad_request`); `waitFor` takes the target, `text` and a `url` substring here, and
// agent-actions-extra.ts adds `state`, `load`, URL globs and `fn`.
import { stripVTControlCharacters } from 'node:util';

import {
  BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS,
  BROWSER_AUTOMATION_MAX_EVALUATION_BYTES,
  type BrowserAutomationTarget,
} from '@overdeck/contracts';
import type { CDPSession, Locator, Page } from 'playwright-core';

import { BrowserAgentError, noPointer, targetLocator, targetPoint, type PointerReporter } from './agent-refs.js';
import type { BrowserUploadFile } from './file-chooser.js';
import { BrowserControlInterrupted } from './session-control.js';

export const MAX_EVALUATION_BYTES = BROWSER_AUTOMATION_MAX_EVALUATION_BYTES;
export const WAIT_POLL_MS = 100;
export const DEFAULT_TIMEOUT_MS = BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS;
const TARGET_COUNT_MS = 250;
const MAX_TARGET_CHARS = 200;

interface Step {
  readonly timeoutMs?: number | undefined;
}

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Playwright dims call-log lines with ANSI escapes when colour is on.
  const reason = stripVTControlCharacters(cause.message)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- element is '))
    .at(-1)
    ?.slice(2);
  return reason === undefined ? message : `${message} Playwright last saw: ${reason}.`;
};

/** Any failure of an agent page operation, as a `BrowserAgentError`. */
export const toOperationError = (cause: unknown, timeoutMs?: number): BrowserAgentError => {
  if (cause instanceof BrowserControlInterrupted) {
    return new BrowserAgentError('browser_interrupted', 'Browser control changed. Take a new snapshot.', { reason: cause.reason });
  }
  if (cause instanceof BrowserAgentError) return cause;
  // PAN-6050 D-4: the page went away mid-call (a crash, or a desktop guest that detached).
  if (cause instanceof Error && cause.name === 'TargetClosedError') {
    return new BrowserAgentError('browser_interrupted', 'The page closed while acting. Take a new snapshot.');
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split('\n')[0] ?? message;
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new BrowserAgentError(
      'browser_timeout',
      withActionabilityReason(firstLine, cause),
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) return new BrowserAgentError('bad_request', firstLine);
  return new BrowserAgentError('browser_element_not_interactable', firstLine);
};

const describeTarget = (target: BrowserAutomationTarget | undefined) => JSON.stringify(target ?? null);

/**
 * Playwright's timeout names neither the target nor why it waited. Counting only after the
 * wait failed keeps auto-wait intact, but the count describes the page after the timeout, not
 * what the click did: Playwright can dispatch the click and then time out waiting for the
 * navigation it started.
 */
const namedTargetTimeout = async (locator: Locator, target: BrowserAutomationTarget | undefined, cause: unknown) => {
  if (!(cause instanceof Error && cause.name === 'TimeoutError')) return cause;
  const selector = describeTarget(target);
  // The warning leads and the target is capped, so a reply cut short still carries the warning.
  const named =
    selector.length > MAX_TARGET_CHARS ? `${selector.slice(0, MAX_TARGET_CHARS).replace(/[\uD800-\uDBFF]$/, '')}...` : selector;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const reason =
    matches === undefined
      ? `The click may have happened; check the page before retrying. Whether ${named} still matches an element is unknown.`
      : matches === 0
        ? `The click may have happened and removed its target or navigated; check the page before retrying. No element matches ${named} after the timeout; take a fresh snapshot and use its ref.`
        : `The click may have happened; check the page before retrying. ${named} still matches an element after the timeout.`;
  const message = withActionabilityReason(reason, cause);
  return new BrowserAgentError('browser_timeout', message, { reason: message });
};

const pointOf = (target: BrowserAutomationTarget | undefined) => (target && 'x' in target ? target : {});

export interface ClickInput extends Step {
  readonly target: BrowserAutomationTarget;
  readonly button?: 'left' | 'right' | 'middle' | undefined;
  readonly clickCount?: number | undefined;
}

const clickTarget = async (page: Page, locator: Locator | null, input: ClickInput, timeout: () => number, pointer: PointerReporter) => {
  const point = await targetPoint(page, locator, pointOf(input.target), timeout);
  await pointer(point, 'click');
  const options = { button: input.button ?? 'left', clickCount: input.clickCount ?? 1 } as const;
  const clicked = locator === null ? page.mouse.click(point.x, point.y, options) : locator.click({ ...options, timeout: timeout() });
  let onDialog = () => {};
  const dialogOpened = new Promise<'dialog'>((resolve) => {
    onDialog = () => resolve('dialog');
    page.once('dialog', onDialog);
  });
  try {
    if ((await Promise.race([clicked, dialogOpened])) === 'dialog') void clicked.catch(() => undefined);
  } finally {
    page.off('dialog', onDialog);
  }
  return point;
};

/** Return when a dialog opens; waiting for the action to finish would block until dialog resolution. */
export const click = async (page: Page, input: ClickInput, pointer: PointerReporter = noPointer) => {
  // One deadline across steps; Playwright reads 0 as none.
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input.target);
  try {
    return await clickTarget(page, locator, input, remaining, pointer);
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout(locator, input.target, cause);
  }
};

type FocusCandidate = {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
export const focusTextTarget = (target: FocusCandidate | null) => {
  let element = target ?? (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document.activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // Focus inside a frame cannot be checked from here, and an editable frame would pass as contentEditable.
    if (element && ['IFRAME', 'FRAME', 'FENCEDFRAME', 'OBJECT', 'EMBED'].includes(element.tagName)) return false;
  }
  if (element == null) return false;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'];
  const textControl = element.tagName === 'TEXTAREA' || (element.tagName === 'INPUT' && !nonText.includes(element.type ?? 'text'));
  if (!(textControl || element.isContentEditable) || element.disabled || element.readOnly) return false;
  element.focus?.();
  const active = element.getRootNode().activeElement;
  return active != null && (active === element || element.contains(active));
};

// Playwright's own timeout covers finding the element, not a page that stops answering the evaluation.
export const pageAnswer = async <A>(answer: Promise<A>, timeout: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrowserAgentError('browser_timeout', `The page did not answer within ${timeout}ms, so no text was typed.`, { timeoutMs: timeout })),
      timeout,
    );
  });
  return await Promise.race([answer, expired]).finally(() => clearTimeout(timer));
};

// Serialized into the page's main world, so it must not reference module scope.
const valueOnlyInput = (target: FocusCandidate & { closest(selector: string): { readonly control: FocusCandidate | null } | null }) => {
  // As fill does, a target that is not a control stands for its label's control.
  const element = target.tagName === 'INPUT' ? target : target.closest('label')?.control;
  return element?.tagName === 'INPUT' && ['color', 'date', 'datetime-local', 'month', 'range', 'time', 'week'].includes(element.type ?? '');
};

// Keys reach pages that build their value from keydown. Line breaks stay text: Enter would submit the form.
const typeKeys = async (page: Page, text: string, timeoutMs: number, deadline: number) => {
  let typed = 0;
  for (const [index, part] of text.split(/([\r\n]+)/u).entries()) {
    // Keys cost about a millisecond each, so long text is sent in pieces that stop at the deadline.
    const pieces = index % 2 === 1 ? [part] : (part.match(/[^]{1,64}/gu) ?? []);
    for (const piece of pieces) {
      if (Date.now() >= deadline) {
        const reason = `Typing stopped after ${typed} of ${text.length} characters, which the field now holds. Type the rest in another call or raise timeoutMs.`;
        throw new BrowserAgentError('browser_timeout', reason, { timeoutMs, reason });
      }
      if (index % 2 === 1) await page.keyboard.insertText(piece);
      else await page.keyboard.type(piece);
      typed += piece.length;
    }
  }
};

export interface TypeInput extends Step {
  readonly target?: BrowserAutomationTarget | undefined;
  readonly text: string;
  readonly clear?: boolean | undefined;
}

export const type = async (page: Page, input: TypeInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input.target);
  if (locator !== null && input.clear) {
    // Pickers and sliders take a value such as 2026-01-31 only from fill, and some reject an empty one.
    const timeout = remaining();
    if (await pageAnswer(locator.evaluate(valueOnlyInput as unknown as (element: unknown) => boolean, undefined, { timeout }), timeout)) {
      await locator.fill(input.text, { timeout: remaining() });
      return;
    }
    // fill follows a label to its control and leaves that control focused for the keys.
    await locator.fill('', { timeout: remaining() });
    await typeKeys(page, input.text, timeoutMs, deadline);
    return;
  }
  const focused =
    locator === null
      ? await pageAnswer(page.evaluate(focusTextTarget, null), remaining())
      : await locator.evaluate(focusTextTarget as unknown as (element: unknown) => boolean, undefined, { timeout: remaining() });
  if (focused !== true) {
    throw new BrowserAgentError('browser_element_not_interactable', 'The target is not an enabled text field, so no text was typed.');
  }
  if (input.clear) {
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Delete');
  }
  await typeKeys(page, input.text, timeoutMs, deadline);
};

export const hover = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget }, pointer: PointerReporter = noPointer) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input.target);
  const point = await targetPoint(page, locator, pointOf(input.target), remaining);
  await pointer(point, 'move');
  if (locator === null) {
    await page.mouse.move(point.x, point.y);
    return;
  }
  await locator.hover({ timeout: remaining() });
};

export const select = async (page: Page, input: Step & { readonly target: BrowserAutomationTarget; readonly values: readonly string[] }) => {
  const locator = targetLocator(page, input.target);
  if (locator === null) throw new BrowserAgentError('bad_request', 'select needs an element target, not a point.');
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const options = await locator.evaluate(
    (element) =>
      element.tagName === 'SELECT'
        ? Array.from((element as unknown as { options: ArrayLike<{ value: string; label: string }> }).options, ({ value, label }) => ({
            value,
            label: label.trim(),
          }))
        : null,
    undefined,
    { timeout },
  );
  const values =
    options &&
    input.values.map(
      (entry) => (options.find((option) => option.value === entry) ?? options.find((option) => option.label === entry.trim()))?.value ?? entry,
    );
  if (values === null) {
    throw new BrowserAgentError('browser_element_not_interactable', 'This element is not a <select>. Click a custom dropdown, then click its option.');
  }
  return { selected: await locator.selectOption(values, { timeout }) };
};

export const drag = async (
  page: Page,
  input: Step & { readonly source: BrowserAutomationTarget; readonly target: BrowserAutomationTarget },
  pointer: PointerReporter = noPointer,
) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const source = targetLocator(page, input.source);
  const target = targetLocator(page, input.target);
  const start = await targetPoint(page, source, pointOf(input.source), remaining);
  await pointer(start, 'move');
  if (source === null || target === null) {
    // A point at either end: drag with the mouse.
    const end = await targetPoint(page, target, pointOf(input.target), remaining);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await pointer(end, 'move');
    await page.mouse.move(end.x, end.y, { steps: 5 });
    await page.mouse.up();
    return;
  }
  // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
  // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
  const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const end = await target.boundingBox({ timeout: remaining() }).catch(() => null);
  if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, 'move');
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

/** Sets files on an `<input type=file>` target; false when there is no target (the open picker answers). */
export const setInputFiles = async (
  page: Page,
  input: Step & { readonly target?: BrowserAutomationTarget | undefined; readonly files: readonly BrowserUploadFile[] },
) => {
  const locator = targetLocator(page, input.target);
  if (locator === null) return false;
  await locator.setInputFiles([...input.files], { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

export const press = async (page: Page, input: { readonly key: string; readonly modifiers?: readonly string[] | undefined }) => {
  await page.keyboard.press([...(input.modifiers ?? []), input.key].join('+'));
};

export const scroll = async (
  page: Page,
  input: { readonly target?: BrowserAutomationTarget | undefined; readonly deltaX?: number | undefined; readonly deltaY?: number | undefined },
) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const locator = targetLocator(page, input.target);
  if (locator === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
    return;
  }
  await locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta);
};

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = cdp.send('Runtime.evaluate', { expression: '0' }).then(
    () => true,
    () => true,
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send('Runtime.terminateExecution').catch(() => undefined);
};

interface EvaluateResult {
  readonly result: { readonly value?: unknown; readonly description?: string };
  readonly exceptionDetails?: {
    readonly text: string;
    readonly scriptId?: string;
    readonly stackTrace?: unknown;
    readonly exception?: { readonly className?: string; readonly description?: string };
  };
}

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (cdp: CDPSession, input: { readonly expression: string; readonly awaitPromise?: boolean | undefined }, timeoutMs: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      void cdp.send('Runtime.terminateExecution').catch(() => undefined);
      reject(new BrowserAgentError('browser_timeout', `Evaluation did not finish within ${timeoutMs}ms and was stopped.`));
    }, timeoutMs);
  });
  const params = { expression: input.expression, awaitPromise: input.awaitPromise ?? true, returnByValue: true };
  // The devtools console's replMode allows top-level await but returns a trailing promise unawaited,
  // so it only retries what the page's parser rejected. A parse error has a scriptId but no stack and
  // ran nothing; a browser-internal rejection has neither.
  const evaluation = (cdp.send('Runtime.evaluate', params) as Promise<EvaluateResult>).then((classic) => {
    const failure = classic.exceptionDetails;
    const unparsed = failure?.exception?.className === 'SyntaxError' && failure.scriptId !== undefined && failure.stackTrace === undefined;
    return unparsed && !timedOut && input.expression.includes('await')
      ? (cdp.send('Runtime.evaluate', { ...params, replMode: true }) as Promise<EvaluateResult>)
      : classic;
  });
  void evaluation.catch(() => undefined);
  const result = await Promise.race([evaluation, expired]).finally(() => clearTimeout(timer));
  if (result.exceptionDetails) {
    throw new BrowserAgentError('bad_request', result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  const value = 'value' in result.result ? result.result.value : (result.result.description ?? null);
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new BrowserAgentError('browser_result_too_large', `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`, {
      maximumBytes: MAX_EVALUATION_BYTES,
    });
  }
  return value;
};

export interface WaitForInput {
  readonly target?: BrowserAutomationTarget | undefined;
  readonly text?: string | undefined;
  readonly urlIncludes?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** More conditions that must hold too (agent-actions-extra.ts). */
  readonly extraChecks?: ReadonlyArray<() => Promise<boolean>>;
}

/** Polls every 100 ms until every condition holds, or fails at the timeout. */
export const waitFor = async (page: Page, input: WaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input.target);
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [...(input.extraChecks ?? [])];
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    // A navigation can destroy the context mid-check; that counts as not yet.
    checks.push(() =>
      page
        .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
        .then((found) => found === true)
        .catch(() => false),
    );
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  // `count()` and `evaluate()` take no timeout; a stalled check would hold the tab's control queue.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrowserAgentError('browser_timeout', `Waited ${timeoutMs}ms without every condition holding.`, { timeoutMs })),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const results = await Promise.race([Promise.all(checks.map((check) => check())), expired]);
      if (results.every(Boolean)) return;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
};
