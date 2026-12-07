import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { installNavigationGate, type NavigationGateDeps, type SiteDisplaySetting } from '../navigation-gate.js';

// PAN-6044 WI-10: the per-tab Fetch document gate (§5.8, D-6).

class GateCdp extends EventEmitter {
  readonly sent: Array<{ method: string; params?: unknown }> = [];
  failing = new Set<string>();
  /** Methods that never answer, as Chromium holds Emulation during a navigation (CP-A). */
  hanging = new Set<string>();
  async send(method: string, params?: unknown): Promise<unknown> {
    this.sent.push({ method, params });
    if (this.failing.has(method)) throw new Error(`${method} failed`);
    if (this.hanging.has(method)) return new Promise(() => undefined);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    return {};
  }
}

class GatePage extends EventEmitter {
  readonly frame = { main: true };
  currentUrl = 'about:blank';
  viewport = { width: 1280, height: 800 };
  mainFrame() {
    return this.frame;
  }
  url() {
    return this.currentUrl;
  }
  viewportSize() {
    return this.viewport;
  }
  async setViewportSize() {}
}

const browserVersion = { product: 'HeadlessChrome/153.0.8010.12', userAgent: 'Mozilla/5.0 HeadlessChrome/153.0.0.0 Safari/537.36' };

const setup = async (display: SiteDisplaySetting | null = null, overrides: Partial<NavigationGateDeps> = {}) => {
  const cdp = new GateCdp();
  const page = new GatePage();
  const outputs: unknown[] = [];
  // PAN-6039: the gate's zoom reaches the tab's viewers as a `viewport` output.
  const viewer = { id: 'v', canOperate: true, selectMenu: null, push: (output: unknown) => void outputs.push(output) };
  const tab = { cdp, page, zoomFactor: 1, viewerSet: new Set([viewer]), closing: false, control: { controller: 'v' } };
  const warn = vi.fn();
  const siteDisplay = vi.fn(async () => display);
  const gate = await installNavigationGate(tab as never, {
    siteDisplay,
    identityMode: () => 'standard',
    browserVersion,
    host: { platform: 'linux', arch: 'x64' },
    warn,
    // PAN-6039: fixed defaults, so the operator's config.yaml never reaches these tests.
    displayDefaults: () => ({ zoomPercent: 100, appearance: 'system' }),
    ...overrides,
  });
  cdp.sent.length = 0;
  const pause = async (url: string, frameId = 'main', headers: Record<string, string> = { 'User-Agent': 'old', Accept: '*/*' }) => {
    cdp.emit('Fetch.requestPaused', { requestId: `r-${url}`, request: { url, headers }, frameId });
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { cdp, page, tab, warn, siteDisplay, gate, pause, outputs };
};

const methods = (cdp: GateCdp) => cdp.sent.map((call) => call.method);

describe('installNavigationGate (PAN-6044, §5.8)', () => {
  it('enables Fetch for document requests at the request stage', async () => {
    const cdp = new GateCdp();
    await installNavigationGate({ cdp, page: new GatePage(), zoomFactor: 1 } as never, {
      siteDisplay: async () => null,
      identityMode: () => 'standard',
      browserVersion,
      host: { platform: 'linux', arch: 'x64' },
      warn: () => undefined,
    });
    expect(cdp.sent).toContainEqual({
      method: 'Fetch.enable',
      params: { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] },
    });
  });

  it('applies identity, appearance and zoom to a main-frame request before continuing it', async () => {
    const { cdp, pause, siteDisplay } = await setup({ zoomPercent: 125, appearance: 'dark' });
    await pause('http://localhost:6006/x');
    expect(siteDisplay).toHaveBeenCalledWith('http://localhost:6006/x');
    expect(methods(cdp)).toEqual([
      'Emulation.setUserAgentOverride',
      'Emulation.setEmulatedMedia',
      'Emulation.setDeviceMetricsOverride',
      'Fetch.continueRequest',
    ]);
    const identity = cdp.sent[0]!.params as { userAgentMetadata: { brands: Array<{ brand: string }> } };
    expect(identity.userAgentMetadata.brands.map((entry) => entry.brand)).toEqual(['Chromium', 'Not A(Brand']);
    expect(cdp.sent[1]!.params).toEqual({ media: '', features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    expect(cdp.sent[2]!.params).toMatchObject({ deviceScaleFactor: 2.5 });
    const continued = cdp.sent[3]!.params as { requestId: string; headers: Array<{ name: string; value: string }> };
    expect(continued.requestId).toBe('r-http://localhost:6006/x');
    expect(continued.headers).toContainEqual({ name: 'Accept', value: '*/*' });
    expect(continued.headers.find((header) => header.name === 'User-Agent')!.value).toBe('Mozilla/5.0 Chrome/153.0.0.0 Safari/537.36');
  });

  it("sends viewers the layout size at the site's stored zoom (PAN-6039 D-6)", async () => {
    const { pause, outputs, warn } = await setup({ zoomPercent: 200, appearance: null });
    await pause('https://zoomed.test/');
    expect(outputs).toEqual([{ type: 'viewport', width: 640, height: 400 }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses the default zoom and appearance for a site with no display row (PAN-6039)', async () => {
    const { cdp, pause } = await setup(null, { displayDefaults: () => ({ zoomPercent: 125, appearance: 'light' }) });
    await pause('https://example.com/');
    expect(cdp.sent.find((call) => call.method === 'Emulation.setEmulatedMedia')!.params).toEqual({
      media: '',
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });
    // 125 % at the render scale of 2.
    expect(cdp.sent.find((call) => call.method === 'Emulation.setDeviceMetricsOverride')!.params).toMatchObject({ deviceScaleFactor: 2.5 });
  });

  it('still continues the request exactly once when Emulation.setUserAgentOverride throws', async () => {
    const { cdp, pause, warn } = await setup({ zoomPercent: null, appearance: 'light' });
    cdp.failing.add('Emulation.setUserAgentOverride');
    await pause('https://a.test/');
    expect(methods(cdp).filter((method) => method === 'Fetch.continueRequest')).toHaveLength(1);
    // The other settings still apply.
    expect(methods(cdp)).toContain('Emulation.setEmulatedMedia');
    expect(warn).toHaveBeenCalled();
  });

  it('continues the request while Emulation commands are still unanswered (CP-A)', async () => {
    const { cdp, pause } = await setup({ zoomPercent: 125, appearance: 'dark' });
    cdp.hanging.add('Emulation.setUserAgentOverride');
    cdp.hanging.add('Emulation.setEmulatedMedia');
    cdp.hanging.add('Emulation.setDeviceMetricsOverride');
    await pause('https://a.test/');
    expect(methods(cdp)).toEqual([
      'Emulation.setUserAgentOverride',
      'Emulation.setEmulatedMedia',
      'Emulation.setDeviceMetricsOverride',
      'Fetch.continueRequest',
    ]);
  });

  it('prepare applies the identity and display of a URL before the host navigates', async () => {
    const { cdp, gate } = await setup({ zoomPercent: null, appearance: 'dark' });
    await gate.prepare('https://secure.chase.com/login');
    expect(methods(cdp)).toEqual(['Emulation.setUserAgentOverride', 'Emulation.setEmulatedMedia']);
    const identity = cdp.sent[0]!.params as { userAgentMetadata: { brands: Array<{ brand: string }> } };
    // The Chase rule gives the main frame the chrome identity in standard mode.
    expect(identity.userAgentMetadata.brands.map((entry) => entry.brand)).toContain('Google Chrome');
    cdp.sent.length = 0;
    await gate.prepare('about:blank');
    expect(cdp.sent).toEqual([]);
  });

  it('continues once even when the display read throws', async () => {
    const { cdp, pause } = await setup(null, {
      siteDisplay: async () => {
        throw new Error('db gone');
      },
    });
    await pause('https://a.test/');
    expect(methods(cdp).filter((method) => method === 'Fetch.continueRequest')).toHaveLength(1);
  });

  it('rewrites identity headers for a Chase iframe in standard mode and sends no Emulation command', async () => {
    const { cdp, pause } = await setup();
    await pause('https://secure.chase.com/frame', 'child', { 'user-agent': 'old', 'sec-ch-ua': '"Chromium";v="153"', Accept: '*/*' });
    expect(methods(cdp)).toEqual(['Fetch.continueRequest']);
    const continued = cdp.sent[0]!.params as { headers: Array<{ name: string; value: string }> };
    expect(continued.headers).toEqual([
      { name: 'user-agent', value: 'Mozilla/5.0 Chrome/153.0.0.0 Safari/537.36' },
      { name: 'sec-ch-ua', value: '"Chromium";v="153", "Google Chrome";v="153", "Not A(Brand";v="99"' },
      { name: 'Accept', value: '*/*' },
    ]);
  });

  it('continues an ordinary iframe request untouched', async () => {
    const { cdp, pause } = await setup();
    await pause('https://ads.example/frame', 'child');
    expect(cdp.sent).toEqual([{ method: 'Fetch.continueRequest', params: { requestId: 'r-https://ads.example/frame' } }]);
  });

  it('continues non-http requests untouched', async () => {
    const { cdp, pause } = await setup({ zoomPercent: 150, appearance: 'dark' });
    await pause('data:text/html,hi');
    expect(cdp.sent).toEqual([{ method: 'Fetch.continueRequest', params: { requestId: 'r-data:text/html,hi' } }]);
  });

  it('re-applies the display on a main-frame framenavigated, not on a subframe one', async () => {
    const { cdp, page, siteDisplay } = await setup({ zoomPercent: null, appearance: 'dark' });
    page.currentUrl = 'https://a.test/#section';
    page.emit('framenavigated', { child: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(cdp.sent).toEqual([]);
    page.emit('framenavigated', page.frame);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(siteDisplay).toHaveBeenCalledWith('https://a.test/#section');
    expect(methods(cdp)).toEqual(['Emulation.setEmulatedMedia']);
  });

  it('refreshDisplay applies the current site again', async () => {
    const { cdp, page, gate } = await setup({ zoomPercent: 125, appearance: null });
    page.currentUrl = 'https://a.test/';
    await gate.refreshDisplay();
    expect(methods(cdp)).toEqual(['Emulation.setEmulatedMedia', 'Emulation.setDeviceMetricsOverride']);
  });
});
