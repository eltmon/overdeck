/**
 * The page-world script against real Chromium and a React 19 development build (PAN-6040,
 * WI-9, checkpoints CP-3 and CP-F). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/page-world.slow.test.ts
 *
 * The button is found in the overlay's isolated world, resolved into the page's main world by
 * backend node id (D-6), and PAGE_WORLD_FUNCTION runs on it there. CP-F passes when the resolved
 * object reaches React's `__reactFiber$` expandos; CP-3 passes when react-grab names the
 * component without a document-start hook. The test logs what `source` (stack[0]) holds.
 */
import type { Browser, CDPSession, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { buildReactFixtureHtml } from '../../../../tests/fixtures/browser/react19-fixture/build.mjs';
import { PAGE_WORLD_FUNCTION } from '../design/page-world.generated.js';
import { defaultEngineDeps, resolveEngine } from '../engine.js';

interface ExecutionContextDescription {
  readonly id: number;
  readonly auxData?: { readonly isDefault?: boolean; readonly frameId?: string };
}

describe('page-world script against real Chromium (PAN-6040 CP-3, CP-F)', () => {
  let browser: Browser;
  let page: Page;
  let cdp: CDPSession;
  const contexts: ExecutionContextDescription[] = [];

  beforeAll(async () => {
    const engine = await resolveEngine(defaultEngineDeps(DEFAULT_NORMALIZED_BROWSER));
    if (!engine.ok) throw new Error(`browser engine unavailable: ${engine.message}`);
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: engine.executablePath, headless: true });
    page = await browser.newPage();
    cdp = await page.context().newCDPSession(page);
    cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.push(context));
    await cdp.send('Runtime.enable');
    await page.setContent((await buildReactFixtureHtml()) as string);
    await page.waitForSelector('#checkout');
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  it('resolves the selected element into the main world and names its React component', async () => {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const frameId = frameTree.frame.id;
    const main = contexts.findLast((context) => context.auxData?.isDefault && context.auxData.frameId === frameId);
    expect(main).toBeDefined();

    const { executionContextId: isolated } = await cdp.send('Page.createIsolatedWorld', {
      frameId,
      worldName: 'overdeck-design',
    });
    const inIsolated = await cdp.send('Runtime.evaluate', {
      expression: 'document.querySelector("#checkout")',
      contextId: isolated,
    });
    const { node } = await cdp.send('DOM.describeNode', { objectId: inIsolated.result.objectId! });
    const { object } = await cdp.send('DOM.resolveNode', {
      backendNodeId: node.backendNodeId,
      executionContextId: main!.id,
    });

    // CP-F: the main-world object sees React's expandos; the isolated one does not.
    const expandos = async (objectId: string) =>
      (
        await cdp.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function(){return Object.keys(this).some((key) => key.startsWith("__reactFiber$"))}',
          returnByValue: true,
        })
      ).result.value as boolean;
    expect(await expandos(object.objectId!)).toBe(true);
    expect(await expandos(inIsolated.result.objectId!)).toBe(false);
    // element-capture.ts resolves without a context id: the frame's default world must be the main one.
    const byDefault = await cdp.send('DOM.resolveNode', { backendNodeId: node.backendNodeId });
    expect(await expandos(byDefault.object.objectId!)).toBe(true);

    const { result, exceptionDetails } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId!,
      functionDeclaration: PAGE_WORLD_FUNCTION,
      awaitPromise: true,
      returnByValue: true,
    });
    expect(exceptionDetails).toBeUndefined();
    const context = result.value as {
      componentName: string | null;
      reactComponents: string | null;
      sourceFile: string | null;
      stack: Array<Record<string, unknown>>;
    };
    console.log(
      `[CP-3] componentName=${context.componentName} reactComponents=${context.reactComponents} ` +
        `sourceFile=${context.sourceFile} source=${JSON.stringify(context.stack[0] ?? null)}`,
    );
    expect(context.componentName).toBe('CheckoutButton');
    expect(context.reactComponents).toBe('<Cart> <CheckoutButton>');
  }, 60_000);
});
