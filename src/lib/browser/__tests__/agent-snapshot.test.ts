import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { BrowserAutomationSnapshotFlags } from '@overdeck/contracts';
import type { CDPSession, Page } from 'playwright-core';

import { BrowserAgentError, STALE_REF_MESSAGE, invalidateRefs, targetLocator } from '../agent-refs.js';
import {
  MASKED_VALUE,
  VALUE_TOO_LONG,
  compactLines,
  dottedPattern,
  interactiveLines,
  maskTree,
  snapshot,
  snapshotDelta,
  withoutUrlLines,
} from '../agent-snapshot.js';

// PAN-6042 WI-7: masked snapshots with generation refs and the Orca flags, against a fake page.

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface FakeOptions {
  tree: () => string;
  visibleText?: string;
  /** Dotted values the isolated world reads, per read. */
  dotted?: (read: number) => string[];
}

function fakePage(options: FakeOptions) {
  const events = new EventEmitter();
  const mainFrame = { parentFrame: () => null };
  let reads = 0;
  const locators: string[] = [];
  const page = {
    on: (event: string, listener: () => void) => events.on(event, listener),
    frames: () => [mainFrame],
    mainFrame: () => mainFrame,
    context: () => ({ newCDPSession: vi.fn() }),
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: vi.fn(async () => ({
      url: 'https://example.com/login',
      title: 'Login',
      loading: false,
      visibleText: options.visibleText ?? '',
    })),
    ariaSnapshot: vi.fn(async () => options.tree()),
    locator: vi.fn((selector: string) => {
      locators.push(selector);
      return { ariaSnapshot: vi.fn(async () => `- main [ref=e1]:\n  - button "Inside" [ref=e2]`) };
    }),
    getByRole: vi.fn((role: string, opts: unknown) => ({ role, opts })),
  };
  const cdp = {
    send: vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: options.dotted?.(++reads) ?? [] } };
      if (method === 'Page.captureScreenshot') return { data: PNG_1x1 };
      // The isolated-world shrink (the viewport renders at scale 2, so the PNG is halved).
      if (method === 'Runtime.callFunctionOn') return { result: { value: PNG_1x1 } };
      return {};
    }),
    detach: vi.fn(async () => undefined),
  };
  return { page: page as unknown as Page, cdp: cdp as unknown as CDPSession, events, locators, raw: page };
}

const take = (fake: ReturnType<typeof fakePage>, flags: BrowserAutomationSnapshotFlags = {}, extra = {}) =>
  snapshot({
    page: fake.page,
    cdp: fake.cdp,
    renderScale: 2,
    flags,
    consoleEntries: [],
    networkEntries: [],
    actionTimeline: [],
    ...extra,
  });

const LOGIN_TREE = [
  '- main [ref=e1]:',
  '  - textbox "Username" [ref=e2]: maria',
  '  - textbox "Password" [ref=e3]: hunter2',
  '  - generic',
  '  - generic [ref=e4]:',
  '  - link "Help" [ref=e5] [cursor=pointer]:',
  '    - /url: https://example.com/help',
  '  - button "Sign in" [ref=e6]',
].join('\n');

describe('snapshot masking', () => {
  it('never shows a password value in the tree or the visible text', async () => {
    const fake = fakePage({ tree: () => LOGIN_TREE, visibleText: 'Password: hunter2', dotted: () => ['hunter2'] });
    const result = await take(fake);
    const tree = String(result.accessibilityTree);
    expect(tree).not.toContain('hunter2');
    expect(result.visibleText).not.toContain('hunter2');
    expect(tree).toContain(`textbox "Password" [ref=`);
    expect(tree).toMatch(new RegExp(`textbox "Password" \\[ref=[^\\]]+\\]: ${MASKED_VALUE}$`, 'm'));
    expect(result.visibleText).toBe(`Password: ${MASKED_VALUE}`);
    expect(tree).toMatch(/textbox "Username" [^\n]*: maria$/m);
    expect(result.untrusted).toBe(true);
  });

  it('retries when a password value changes between the two reads', async () => {
    const fake = fakePage({ tree: () => LOGIN_TREE, dotted: (read) => (read === 1 ? ['old'] : ['hunter2']) });
    const result = await take(fake);
    expect(String(result.accessibilityTree)).not.toContain('hunter2');
    expect(fake.raw.ariaSnapshot).toHaveBeenCalledTimes(2);
  });

  it('refuses a masked value too long to hide, without retrying', async () => {
    const long = 'p'.repeat(100_000);
    const fake = fakePage({ tree: () => LOGIN_TREE, dotted: () => [long] });
    const failure = take(fake);
    await expect(failure).rejects.toThrow(VALUE_TOO_LONG);
    await expect(failure).rejects.toBeInstanceOf(BrowserAgentError);
    expect(fake.raw.ariaSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps the role and attributes but masks a name that holds the value (ported maskTree rule)', () => {
    const pattern = dottedPattern(['e3'])!;
    expect(maskTree('- textbox "e3" [ref=e3]: e3', pattern)).toBe(`- textbox "${MASKED_VALUE}" [ref=e3]: ${MASKED_VALUE}`);
    // Playwright 1.66 marks required fields; the ref must survive there too.
    expect(maskTree('- textbox "e3" [invalid] [required] [ref=e3]: e3', pattern)).toBe(
      `- textbox "${MASKED_VALUE}" [invalid] [required] [ref=e3]: ${MASKED_VALUE}`,
    );
  });
});

describe('snapshot refs', () => {
  it('rewrites native refs with this generation and resolves them, and refuses an old one', async () => {
    const fake = fakePage({ tree: () => LOGIN_TREE });
    const first = String((await take(fake)).accessibilityTree);
    const ref = /button "Sign in" \[ref=([^\]]+)\]/.exec(first)![1]!;
    expect(ref).toMatch(/^[0-9a-f]+[0-9a-z]*-e6$/);
    targetLocator(fake.page, { ref: `aria-ref=${ref}` });
    expect(fake.locators.at(-1)).toBe('aria-ref=e6');
    targetLocator(fake.page, { ref });
    expect(fake.locators.at(-1)).toBe('aria-ref=e6');

    await take(fake);
    expect(() => targetLocator(fake.page, { ref })).toThrow(STALE_REF_MESSAGE);
    const second = String((await take(fake)).accessibilityTree);
    const next = /button "Sign in" \[ref=([^\]]+)\]/.exec(second)![1]!;
    invalidateRefs(fake.page);
    expect(() => targetLocator(fake.page, { ref: next })).toThrowError(
      expect.objectContaining({ code: 'browser_stale_ref' }),
    );
  });

  it('resolves find targets through getBy*, and a point target to no element', () => {
    const fake = fakePage({ tree: () => '' });
    targetLocator(fake.page, { find: { by: 'role', value: 'button', name: 'Save', exact: true } });
    expect(fake.raw.getByRole).toHaveBeenCalledWith('button', { exact: true, name: 'Save' });
    expect(targetLocator(fake.page, { x: 1, y: 2 })).toBeNull();
  });
});

describe('snapshot flags', () => {
  it('applies interactive, compact and urls=false to the tree', () => {
    const shaped = interactiveLines(compactLines(withoutUrlLines(LOGIN_TREE)));
    expect(shaped.split('\n')).toEqual([
      '  - textbox "Username" [ref=e2]: maria',
      '  - textbox "Password" [ref=e3]: hunter2',
      '  - link "Help" [ref=e5] [cursor=pointer]:',
      '  - button "Sign in" [ref=e6]',
    ]);
    expect(compactLines(LOGIN_TREE)).not.toMatch(/^ {2}- generic$/m);
    expect(compactLines(LOGIN_TREE)).toContain('  - generic [ref=e4]:');
    expect(withoutUrlLines(LOGIN_TREE)).not.toContain('/url:');
  });

  it('treats the address of a frame like the address of a link', async () => {
    const tree = '- iframe [ref=e1]:\n  - /baseURI: data:text/html;base64,c2VjcmV0\n  - link "In" [ref=f1e1]:\n    - /url: /deep';
    const withUrls = String((await take(fakePage({ tree: () => tree }), { urls: true })).accessibilityTree);
    expect(withUrls).toContain('- /baseURI: data:');
    expect(withUrls).not.toContain('c2VjcmV0');
    expect(withUrls).toContain('- /url: /deep');
    expect(String((await take(fakePage({ tree: () => tree }))).accessibilityTree)).not.toMatch(/baseURI|\/url/);
  });

  it('drops /url: lines unless urls is true, and snapshots a selector subtree at a depth', async () => {
    const fake = fakePage({ tree: () => LOGIN_TREE });
    expect(String((await take(fake)).accessibilityTree)).not.toContain('/url:');
    expect(String((await take(fake, { urls: true })).accessibilityTree)).toContain('/url: https://example.com/help');
    const scoped = await take(fake, { selector: 'main', depth: 2 });
    expect(fake.locators).toContain('main');
    expect(String(scoped.accessibilityTree)).toContain('button "Inside"');
  });

  it('answers a delta: the whole tree first, then only the added and removed lines', async () => {
    let tree = LOGIN_TREE;
    const fake = fakePage({ tree: () => tree });
    let baseline: readonly string[] | undefined;
    const deltaBaseline = { get: () => baseline, set: (lines: readonly string[]) => (baseline = lines) };
    const first = await take(fake, { delta: true }, { deltaBaseline });
    expect(first.delta).toBeUndefined();
    expect(String(first.accessibilityTree)).toContain('button "Sign in"');

    tree = `${LOGIN_TREE}\n  - button "Cancel" [ref=e7]`;
    const second = await take(fake, { delta: true }, { deltaBaseline });
    expect(second.delta?.removed).toEqual([]);
    expect(second.delta?.added).toHaveLength(1);
    expect(second.delta?.added[0]).toMatch(/^ {2}- button "Cancel" \[ref=[^\]]+-e7\]$/);
    expect(second.accessibilityTree).toBeNull();
  });

  it('computes a delta without refs or boxes', () => {
    const { added, removed } = snapshotDelta('- button "A" [ref=g2-e1] [box=1,2,3,4]\n- link "B" [ref=g2-e2]', [
      '- button "A"',
      '- link "C"',
    ]);
    expect(added).toEqual(['- link "B" [ref=g2-e2]']);
    expect(removed).toEqual(['- link "C"']);
  });

  it('returns an image only when asked, and saves it under browser-captures', async () => {
    const fake = fakePage({ tree: () => LOGIN_TREE });
    expect((await take(fake)).screenshot).toBeUndefined();
    const withImage = await take(fake, { includeImage: true });
    expect(withImage.screenshot).toEqual({ mimeType: 'image/png', data: PNG_1x1, width: 1, height: 1 });

    const home = await mkdtemp(join(tmpdir(), 'pan-6042-capture-'));
    try {
      const saved = await take(fake, { save: true }, { save: { overdeckHome: home, agentId: 'agent-pan-1', tabId: 'tab-1', now: () => 42 } });
      expect(saved.screenshot).toBeUndefined();
      expect(saved.screenshotPath).toBe(join(home, 'tmp', 'browser-captures', 'agent-pan-1', 'tab-1-42.png'));
      expect((await readFile(saved.screenshotPath!)).toString('base64')).toBe(PNG_1x1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
