/**
 * The page-world script against real Chromium and a React 19 development build (PAN-6040,
 * WI-9, checkpoints CP-3 and CP-F). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/page-world.slow.test.ts
 *
 * The button is found in the overlay's isolated world, resolved into the page's main world by
 * backend node id (D-6), and PAGE_WORLD_FUNCTION runs on it there. CP-F passes when the resolved
 * object reaches React's `__reactFiber$` expandos.
 *
 * CP-3 result (2026-12-05, Chromium 153, React 19.3.1 development build): without a document-start
 * hook react-grab returns no component and no stack, so the page-world script names the component
 * from the fiber chain; with PAGE_WORLD_INSTALL registered for new documents (what
 * design-session.ts does on the first start) and the page reloaded, react-grab names it and returns
 * the component stack. Both are checked here; the test logs what `source` (stack[0]) holds.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Browser, CDPSession, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { buildReactFixtureHtml } from '../../../../tests/fixtures/browser/react19-fixture/build.mjs';
import { PAGE_WORLD_FUNCTION, PAGE_WORLD_INSTALL } from '../design/page-world.generated.js';
import { defaultEngineDeps, resolveEngine } from '../engine.js';

interface ExecutionContextDescription {
  readonly id: number;
  readonly auxData?: { readonly isDefault?: boolean; readonly frameId?: string };
}

describe('page-world script against real Chromium (PAN-6040 CP-3, CP-F)', () => {
  let browser: Browser;
  let page: Page;
  let cdp: CDPSession;
  let server: Server;
  let url: string;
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
    const html = (await buildReactFixtureHtml()) as string;
    server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await page.goto(url);
    await page.waitForSelector('#checkout');
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  /** PAGE_WORLD_FUNCTION on the button, run in the page's main world. */
  const captureButton = async () => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("#checkout")' });
    const called = await cdp.send('Runtime.callFunctionOn', {
      objectId: result.objectId!,
      functionDeclaration: PAGE_WORLD_FUNCTION,
      awaitPromise: true,
      returnByValue: true,
    });
    expect(called.exceptionDetails).toBeUndefined();
    return called.result.value as { componentName: string | null; stack: Array<{ functionName: string | null }> };
  };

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

  it('names the component through react-grab, with its stack, once installed at document start', async () => {
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_WORLD_INSTALL });
    await page.reload();
    await page.waitForSelector('#checkout');
    const context = await captureButton();
    console.log(`[CP-3 installed] componentName=${context.componentName} stack=${JSON.stringify(context.stack.map((frame) => frame.functionName))}`);
    expect(context.componentName).toBe('CheckoutButton');
    expect(context.stack.map((frame) => frame.functionName)).toContain('CheckoutButton');
  }, 60_000);
});
