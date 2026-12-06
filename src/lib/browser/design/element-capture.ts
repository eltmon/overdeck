/**
 * Element context across both worlds (PAN-6040, WI-13, PRD D-6, FR-7, FR-10).
 *
 * For each selected id: the isolated-world context (ELEMENT_CONTEXT_SOURCE run on the overlay's
 * `elementFor(id)`), then the page-world React data. Page code cannot reach the overlay's world
 * and the overlay's world cannot see React's fiber expandos, so the element is moved by node:
 * the overlay world's handle → `DOM.describeNode` → `backendNodeId` → `DOM.resolveNode`, which
 * resolves into the frame's default (main) world → `Runtime.callFunctionOn(PAGE_WORLD_FUNCTION)`.
 * The page-world call gets ELEMENT_CONTEXT_TIMEOUT_MS; on timeout or error the context keeps the
 * isolated-world fields with a null component and source. The merged result is re-clamped and
 * redacted on the server (grab-payload.ts) before anything sees it.
 */
import {
  BROWSER_DESIGN_LIMITS,
  formatGrabPayloadsForClipboard,
  formatSingleGrabPayloadAsText,
  type BrowserGrabPayload,
} from '@overdeck/contracts';
import { Schema } from 'effect';

import type { ServerTab, ViewerHandle } from '../host-types.js';
import { ELEMENT_CONTEXT_SOURCE } from './element-context.generated.js';
import { clampGrabPayload } from './grab-payload.js';
import { PAGE_WORLD_FUNCTION } from './page-world.generated.js';

/** FR-7: the page-world capture gets this long before the context goes without React data. */
export const ELEMENT_CONTEXT_TIMEOUT_MS = 5_000;

const OVERLAY = 'globalThis.__overdeckDesignOverlay';

/** A selected element left the page (or Design Mode ended) before it could be captured. */
export class DesignSelectionGoneError extends Schema.TaggedErrorClass<DesignSelectionGoneError>()('DesignSelectionGoneError', {
  id: Schema.String,
}) {
  override get message() {
    return 'The selected element is no longer on the page.';
  }
}

interface PageWorldResult {
  readonly componentName?: unknown;
  readonly stack?: unknown;
  readonly reactComponents?: unknown;
  readonly sourceFile?: unknown;
}

/** Resolves to null after `ms`, so a hung page cannot hold a capture. */
function withTimeout<A>(work: Promise<A>, ms: number): Promise<A | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Runs the page-world script on the element with this overlay id; null on any failure. */
async function pageWorldContext(tab: ServerTab, contextId: number, id: string): Promise<PageWorldResult | null> {
  const { cdp } = tab;
  const handles: string[] = [];
  try {
    const isolated = await cdp.send('Runtime.evaluate', {
      expression: `${OVERLAY}.elementFor(${JSON.stringify(id)})`,
      contextId,
      returnByValue: false,
    });
    const isolatedId = isolated.result?.objectId;
    if (!isolatedId) return null;
    handles.push(isolatedId);
    const { node } = await cdp.send('DOM.describeNode', { objectId: isolatedId });
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.backendNodeId });
    if (!object.objectId) return null;
    handles.push(object.objectId);
    const called = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: PAGE_WORLD_FUNCTION,
      awaitPromise: true,
      returnByValue: true,
    });
    if (called.exceptionDetails) return null;
    const value: unknown = called.result?.value;
    return typeof value === 'object' && value !== null ? (value as PageWorldResult) : null;
  } catch {
    return null;
  } finally {
    for (const objectId of handles) void cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }
}

/** Captures one element: isolated-world fields, page-world React data, merged and clamped. */
async function captureElement(tab: ServerTab, contextId: number, id: string): Promise<BrowserGrabPayload> {
  const isolated = await tab.cdp.send('Runtime.evaluate', {
    expression: `(() => { const element = ${OVERLAY}.elementFor(${JSON.stringify(id)}); return element ? (${ELEMENT_CONTEXT_SOURCE})(element) : null; })()`,
    contextId,
    returnByValue: true,
  });
  const raw: unknown = isolated.exceptionDetails ? null : isolated.result?.value;
  if (typeof raw !== 'object' || raw === null) throw new DesignSelectionGoneError({ id });
  const page = await withTimeout(pageWorldContext(tab, contextId, id), ELEMENT_CONTEXT_TIMEOUT_MS);
  const base = raw as Record<string, unknown>;
  const target = (base.target ?? {}) as Record<string, unknown>;
  const stack = Array.isArray(page?.stack) ? page.stack : [];
  const merged = {
    ...base,
    target: { ...target, reactComponents: page?.reactComponents ?? null, sourceFile: page?.sourceFile ?? null },
    componentName: page?.componentName ?? null,
    source: stack[0] ?? null,
    stack,
  };
  const payload = clampGrabPayload(merged, tab.page.url());
  if (!payload) throw new DesignSelectionGoneError({ id });
  return payload;
}

/** The element contexts of these overlay ids, in order. Unknown ids fail with DesignSelectionGoneError. */
export async function captureElements(tab: ServerTab, ids: ReadonlyArray<string>): Promise<BrowserGrabPayload[]> {
  const session = tab.design;
  if (!session?.active) throw new DesignSelectionGoneError({ id: ids[0] ?? '' });
  const payloads: BrowserGrabPayload[] = [];
  for (const id of ids) payloads.push(await captureElement(tab, session.contextId, id));
  return payloads;
}

/** The label the overlay gave an element, else its tag (the `designGrab` output's label). */
function labelOf(tab: ServerTab, id: string, payload: BrowserGrabPayload): string {
  const state = tab.design?.state;
  const known = [...(state?.selection ?? []), ...(state?.hover ? [state.hover] : []), ...(state?.held ? [state.held] : [])].find(
    (target) => target.id === id,
  );
  return (known?.label ?? payload.target.tagName).slice(0, BROWSER_DESIGN_LIMITS.labelMaxLength);
}

/** `designGrab{ids}`: captures the elements and pushes their context text to the viewer (FR-10). */
export async function grabElements(tab: ServerTab, viewer: ViewerHandle, ids: ReadonlyArray<string>): Promise<void> {
  const payloads = await captureElements(tab, ids);
  const first = payloads[0];
  if (!first) return;
  const text = payloads.length === 1 ? formatSingleGrabPayloadAsText(first) : formatGrabPayloadsForClipboard(payloads);
  viewer.push({
    type: 'designGrab',
    ids: [...ids],
    label: labelOf(tab, ids[0]!, first),
    text: text.slice(0, BROWSER_DESIGN_LIMITS.grabTextMaxLength),
  });
}
