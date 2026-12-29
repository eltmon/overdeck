import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import MobileApp from '../MobileApp';
import { mobileSignInPath, mobileTimelapsePath, readMobileRoute } from '../mobileNavigation';
import { MobilePairScreen, parsePairingInput } from '../MobilePairScreen';
import { useConnectionState } from '../../../lib/connectionState';

vi.mock('../../EventRouter', () => ({ EventRouter: () => null }));
// The shell is under test here; the screens have their own suites.
vi.mock('../PhoneHome', () => ({ PhoneHome: () => <h2>Your work</h2> }));
vi.mock('../MobileNeedsYou', () => ({ MobileNeedsYou: () => <h2>Needs you</h2> }));
vi.mock('../MobileConversations', () => ({ MobileConversations: () => <h2>Conversations</h2> }));
vi.mock('../MobileUsage', () => ({ MobileUsage: () => <h2>Usage screen</h2> }));
vi.mock('../browser/MobileBrowserScreen', () => ({
  MobileBrowserScreen: ({ tabId, onOpen, onBack }: { tabId: string | null; onOpen: (id: string) => void; onBack: () => void }) =>
    tabId ? (
      <div>
        <h2>{`viewer ${tabId}`}</h2>
        <button type="button" onClick={onBack}>Back to tabs</button>
      </div>
    ) : (
      <button type="button" onClick={() => onOpen('tab-9')}>browser-row</button>
    ),
}));
vi.mock('../../signIn/SignInScreen', () => ({
  default: ({ groupId, onClose }: { groupId: string; onClose: () => void }) => (
    <div>
      <h2>{`sign-in screen ${groupId}`}</h2>
      <button type="button" onClick={onClose}>Close</button>
    </div>
  ),
}));
vi.mock('../MobilePipeline', () => ({
  MobilePipeline: ({ onOpen }: { onOpen: (id: string) => void }) => (
    <button type="button" onClick={() => onOpen('PAN-7')}>pipeline-row</button>
  ),
}));
vi.mock('../MobileIssueSheet', () => ({
  MobileIssueSheet: ({ issueId, event, onBack }: { issueId: string; event: { kind: string; at: string | null } | null; onBack: () => void }) => (
    <div>
      <h2>{`sheet ${issueId}`}</h2>
      {event && <p data-testid="mobile-issue-event">{event.kind === 'stopped' ? 'Agent stopped responding' : event.kind}</p>}
      <button type="button" onClick={onBack}>Back</button>
    </div>
  ),
}));
// PAN-6709: the lazy timelapse screen, stubbed to show the props the shell passes.
vi.mock('../timelapse/MobileTimelapseScreen', () => ({
  default: ({ target, issueId, onBack }: {
    target: { kind: 'project'; projectKey: string } | { kind: 'workspace'; workspaceId: string };
    issueId: string | null;
    onBack: () => void;
  }) => (
    <div>
      <h2>{`timelapse ${target.kind === 'project' ? target.projectKey : target.workspaceId} ${issueId ?? 'no-issue'}`}</h2>
      <button type="button" onClick={onBack}>Back</button>
    </div>
  ),
}));
vi.mock('../timelapse/MobileTimelapseProjects', () => ({
  MobileTimelapseProjects: ({ onOpen }: { onOpen: (key: string) => void }) => (
    <button type="button" onClick={() => onOpen('overdeck')}>timelapse-project-row</button>
  ),
}));
vi.mock('../../push/TurnOnNotificationsButton', () => ({ TurnOnNotificationsButton: () => null }));
// PAN-6264: MobileApp mounts useNotificationPauseSync() (D-11), which fetches on mount; the
// shell's own behavior is under test here, not the pause poller, which has its own suite.
vi.mock('../../../lib/notificationPause', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notificationPause')>()),
  useNotificationPauseSync: () => {},
}));
// PAN-7881: the tab "To approve" has its own tests in MobileToApprove.test.tsx.
vi.mock('../../../lib/toApprove', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../lib/toApprove')>();
  return { ...original, useToApprove: () => ({ feed: original.EMPTY_TO_APPROVE, loaded: true }) };
});
// PAN-7408: the line about the network has its own tests in NetworkStatus.test.tsx.
vi.mock('../NetworkLine', () => ({ NetworkLine: () => <p>network line</p> }));
vi.mock('../../NewBuildBanner', () => ({
  NewBuildBanner: ({ safeAreaTop }: { safeAreaTop?: boolean }) => (
    <div data-component="new-build-banner" data-safe-area-top={safeAreaTop ? 'true' : 'false'} />
  ),
}));

const decodeQr = vi.fn<(data: Uint8ClampedArray, width: number, height: number) => { data: string } | null>(() => null);
vi.mock('jsqr', () => ({ default: (data: Uint8ClampedArray, width: number, height: number) => decodeQr(data, width, height) }));

/** The app always mounts under a query client; the settings sheet's version line reads it (PAN-7787). */
function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Answered here, so opening the sheet sends no request.
  client.setQueryData(['backend-health'], { version: '0.102.0' });
  return renderBare(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

// Every test is a new window: nothing was open before it.
beforeEach(() => sessionStorage.clear());

describe('readMobileRoute', () => {
  it('reads each D-3 deep link', () => {
    expect(readMobileRoute('')).toEqual({ tab: 'needs-you', subjectId: null, conversationId: null, issueId: null });
    expect(readMobileRoute('?subject=conv.with.dots')).toEqual({ tab: 'needs-you', subjectId: 'conv.with.dots', conversationId: null, issueId: null });
    expect(readMobileRoute('?tab=conversations')).toEqual({ tab: 'conversations', subjectId: null, conversationId: null, issueId: null });
    expect(readMobileRoute('?conversation=42')).toEqual({ tab: 'conversations', subjectId: null, conversationId: '42', issueId: null });
    expect(readMobileRoute('?conversation=%40env-a%2Fconv-9')).toEqual({ tab: 'conversations', subjectId: null, conversationId: '@env-a/conv-9', issueId: null });
    expect(readMobileRoute('?tab=usage', '/m')).toEqual({ tab: 'usage', subjectId: null, conversationId: null, issueId: null });
    for (const tab of ['home', 'projects', 'tools']) {
      expect(readMobileRoute(`?tab=${tab}`)).toEqual({ tab, subjectId: null, conversationId: null, issueId: null });
    }
  });

  it('reads the PAN-6051 browser path: a tab, an owner filter, or every owner', () => {
    expect(readMobileRoute('?tab=t1', '/m/browser')).toEqual({
      tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserTabId: 't1', browserOwner: null,
    });
    expect(readMobileRoute('?conversation=abc', '/m/browser')).toEqual({
      tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserTabId: null, browserOwner: { kind: 'conversation', name: 'abc' },
    });
    expect(readMobileRoute('?issue=pan-7', '/m/browser/')).toMatchObject({ browserOwner: { kind: 'issue', issueId: 'PAN-7' } });
    expect(readMobileRoute('', '/m/browser')).toMatchObject({ tab: 'browser', browserTabId: null, browserOwner: null });
  });

  it('reads the PAN-7797 sign-in, which wins over a tab', () => {
    expect(readMobileRoute(mobileSignInPath('sign-in:PAN-7').split('?')[1], '/m/browser')).toEqual({
      tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserSignIn: 'sign-in:PAN-7',
    });
    expect(readMobileRoute('?signIn=sign-in%3APAN-7&tab=t1', '/m/browser')).toMatchObject({ browserSignIn: 'sign-in:PAN-7' });
  });

  it('reads the D-4661-3 pipeline path, with the pipeline tab taking precedence over every other query parameter', () => {
    expect(readMobileRoute('', '/m/pipeline')).toEqual({ tab: 'pipeline', issueId: null, subjectId: null, conversationId: null });
    expect(readMobileRoute('?issue=PAN.1', '/m/pipeline/')).toEqual({ tab: 'pipeline', issueId: 'PAN.1', subjectId: null, conversationId: null });
    expect(readMobileRoute('?conversation=4', '/m/pipeline')).toEqual({ tab: 'pipeline', issueId: null, subjectId: null, conversationId: null });
  });

  it('reads the PAN-5219 event and at on a pipeline issue URL', () => {
    expect(readMobileRoute('?issue=PAN-5&event=stopped&at=2026-11-13T19%3A43%3A00.000Z', '/m/pipeline')).toEqual({
      tab: 'pipeline',
      issueId: 'PAN-5',
      subjectId: null,
      conversationId: null,
      issueEvent: { kind: 'stopped', at: '2026-11-13T19:43:00.000Z' },
    });
  });

  it('reads the PAN-6709 timelapse path: the project list, a project or a workspace', () => {
    expect(readMobileRoute('', '/m/timelapse')).toEqual({
      tab: 'timelapse', subjectId: null, conversationId: null, issueId: null, timelapseTarget: null, timelapseIssueId: null,
    });
    expect(readMobileRoute('?project=overdeck&issue=pan-12', '/m/timelapse/')).toMatchObject({
      tab: 'timelapse', timelapseTarget: { kind: 'project', projectKey: 'overdeck' }, timelapseIssueId: 'PAN-12',
    });
    expect(readMobileRoute('?workspace=w1&project=x', '/m/timelapse')).toMatchObject({
      timelapseTarget: { kind: 'workspace', workspaceId: 'w1' }, timelapseIssueId: null,
    });
  });

  it('round-trips mobileTimelapsePath through readMobileRoute (PAN-6709)', () => {
    const cases = [
      { target: null, issueId: null },
      { target: { kind: 'project' as const, projectKey: 'over.deck' }, issueId: 'PAN-12' },
      { target: { kind: 'workspace' as const, workspaceId: '3f2a-9c1e' }, issueId: null },
    ];
    for (const { target, issueId } of cases) {
      const url = new URL(mobileTimelapsePath(target, issueId), 'http://phone.test');
      expect(readMobileRoute(url.search, url.pathname)).toMatchObject({ tab: 'timelapse', timelapseTarget: target, timelapseIssueId: issueId });
    }
  });

  it('drops an unknown event and ignores event on /m', () => {
    expect(readMobileRoute('?issue=PAN-5&event=bogus', '/m/pipeline')).toEqual({
      tab: 'pipeline',
      issueId: 'PAN-5',
      subjectId: null,
      conversationId: null,
    });
    expect(readMobileRoute('?event=stopped')).toEqual({ tab: 'needs-you', subjectId: null, conversationId: null, issueId: null });
  });
});

describe('MobileApp', () => {
  const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);

  function setSecureContext(value: boolean) {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value });
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/m');
    useConnectionState.setState({ sessionAuthFailed: false });
    // The logo sting has its own cases below; keep it out of these.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    register.mockClear();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { register } });
    vi.stubEnv('DEV', false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    useConnectionState.setState({ sessionAuthFailed: false });
  });

  it('renders the pair screen when the session mint failed', () => {
    useConnectionState.setState({ sessionAuthFailed: true });
    render(<MobileApp />);
    expect(screen.getByRole('heading', { name: 'Pair this phone' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).not.toBeInTheDocument();
  });

  it('registers the service worker once in a secure context', () => {
    setSecureContext(true);
    render(<MobileApp />);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  it('does not register the service worker outside a secure context', () => {
    setSecureContext(false);
    render(<MobileApp />);
    expect(register).not.toHaveBeenCalled();
  });

  it('shows the Install button in Settings after beforeinstallprompt', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m?tab=home');
    render(<MobileApp />);
    expect(screen.queryByRole('button', { name: 'Install app' })).not.toBeInTheDocument();
    // Dispatched before Settings opens: the event fires once near page load, long before a tap.
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => {}) });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Settings', exact: true }));
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    const install = within(dialog).getByRole('button', { name: 'Install app' });
    act(() => {
      install.click();
    });
    expect(event.prompt).toHaveBeenCalledTimes(1);
  });

  it('shows the Overdeck lockup and a Settings button that opens the settings sheet (PAN-5208)', () => {
    setSecureContext(false);
    localStorage.removeItem('overdeck.appearance');
    window.history.replaceState(null, '', '/m?tab=home');
    render(<MobileApp />);
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Overdeck')).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'Install app' })).not.toBeInTheDocument();
    expect(within(header).queryByText('Notifications unavailable')).not.toBeInTheDocument();

    fireEvent.click(within(header).getByRole('button', { name: 'Settings', exact: true }));
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(within(dialog).getByRole('radiogroup', { name: 'Appearance' })).toBeInTheDocument();

    document.documentElement.classList.add('dark');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Light/ }));
    expect(localStorage.getItem('overdeck.appearance')).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    localStorage.removeItem('overdeck.appearance');
  });

  it('shows the Setup hints banner with Install app after beforeinstallprompt (PAN-5208)', () => {
    setSecureContext(false);
    localStorage.removeItem('overdeck.m.hintsDismissed');
    render(<MobileApp />);
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => {}) });
    act(() => {
      window.dispatchEvent(event);
    });
    const region = screen.getByRole('region', { name: 'Setup hints' });
    expect(within(region).getByRole('button', { name: 'Install app' })).toBeInTheDocument();
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: 'Install app' })).not.toBeInTheDocument();
  });

  it('has the tabs Home, Chats, Projects and Tools, each with an aria-hidden icon, and marks the open one (PAN-7945)', () => {
    setSecureContext(false);
    render(<MobileApp />);
    const tabs = within(screen.getByRole('navigation', { name: 'Phone sections' })).getAllByRole('button');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Home', 'Chats', 'Projects', 'Tools']);
    for (const tab of tabs) expect(tab.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(tabs.filter((tab) => tab.getAttribute('aria-current') === 'page').map((tab) => tab.textContent)).toEqual(['Home']);
  });

  it('switches tabs through the URL', () => {
    setSecureContext(false);
    render(<MobileApp />);
    act(() => {
      screen.getByRole('button', { name: 'Chats' }).click();
    });
    expect(window.location.search).toBe('?tab=conversations');
    expect(screen.getByRole('heading', { name: 'Conversations' })).toBeInTheDocument();
  });

  it('opens the usage screen from Tools at ?tab=usage (PAN-6058)', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m?tab=tools');
    render(<MobileApp />);
    act(() => {
      screen.getByRole('button', { name: /^Usage/ }).click();
    });
    expect(window.location.search).toBe('?tab=usage');
    expect(screen.getByRole('heading', { name: 'Usage screen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tools', exact: true })).toHaveAttribute('aria-current', 'page');
  });

  it('opens a browser tab full screen from the list and Back returns to the list (PAN-6051)', async () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m?tab=tools');
    render(<MobileApp />);
    act(() => {
      screen.getByRole('button', { name: /^Browser/ }).click();
    });
    expect(window.location.pathname).toBe('/m/browser');
    act(() => {
      screen.getByRole('button', { name: 'browser-row' }).click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?tab=tab-9');
    expect(screen.getByRole('heading', { name: 'viewer tab-9' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).toBeNull();
    act(() => {
      screen.getByRole('button', { name: 'Back to tabs' }).click();
    });
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser'));
    expect(await screen.findByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
  });

  it('shows a sign-in full screen from its address, keeps that address, and closes to Needs you (PAN-7797)', async () => {
    setSecureContext(false);
    window.history.replaceState({}, '', mobileSignInPath('sign-in:PAN-7'));
    render(<MobileApp />);
    expect(await screen.findByRole('heading', { name: 'sign-in screen sign-in:PAN-7' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).toBeNull();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?signIn=sign-in%3APAN-7');
    act(() => {
      screen.getByRole('button', { name: 'Close' }).click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m');
    expect(screen.getByRole('heading', { name: 'Needs you', level: 1 })).toBeInTheDocument();
  });

  it('says the network state below the header of a list, and leaves a full-screen view alone (PAN-7408)', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m?tab=tools');
    render(<MobileApp />);
    expect(screen.getByText('network line')).toBeInTheDocument();
    act(() => {
      screen.getByRole('button', { name: /^Browser/ }).click();
    });
    act(() => {
      screen.getByRole('button', { name: 'browser-row' }).click();
    });
    expect(screen.queryByText('network line')).toBeNull();
  });

  it('opens the pipeline from Projects at /m/pipeline, which belongs to that tab', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]')));
    setSecureContext(false);
    window.history.replaceState(null, '', '/m?tab=projects');
    render(<MobileApp />);
    act(() => {
      screen.getByRole('button', { name: /^Pipeline and issues/ }).click();
    });
    expect(window.location.pathname).toBe('/m/pipeline');
    expect(screen.getByRole('button', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
  });

  it('shows the Codebase timelapse row above the pipeline list and opens the project list (PAN-6709)', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/pipeline');
    render(<MobileApp />);

    const entry = screen.getByTestId('mobile-timelapse-entry');
    const row = screen.getByRole('button', { name: 'pipeline-row' });
    expect(entry.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => {
      entry.click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/timelapse');
    act(() => {
      screen.getByRole('button', { name: 'timelapse-project-row' }).click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/timelapse?project=overdeck');
  });

  it('opening a pipeline row shows the full-screen sheet, and Back restores the list and navigation', async () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/pipeline');
    render(<MobileApp />);

    act(() => {
      screen.getByRole('button', { name: 'pipeline-row' }).click();
    });
    expect(window.location.search).toBe('?issue=PAN-7');
    expect(screen.getByRole('heading', { name: 'sheet PAN-7' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).not.toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: 'Back' }).click();
    });
    expect(await screen.findByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/m/pipeline');
    expect(window.location.search).toBe('');
  });

  it('shows a project timelapse full screen with the tab bar hidden (PAN-6709)', async () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/timelapse?project=overdeck');
    render(<MobileApp />);

    expect(await screen.findByRole('heading', { name: 'timelapse overdeck no-issue' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phone sections' })).not.toBeInTheDocument();
  });

  it('keeps the tab bar on the timelapse project list and marks Projects current (PAN-6709)', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/timelapse');
    render(<MobileApp />);

    expect(screen.getByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
  });

  it('Back from a timelapse opened from an issue sheet returns to that sheet (PAN-6709)', async () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/timelapse?workspace=w-1&issue=PAN-12');
    render(<MobileApp />);

    expect(await screen.findByRole('heading', { name: 'timelapse w-1 PAN-12' })).toBeInTheDocument();
    act(() => {
      screen.getByRole('button', { name: 'Back' }).click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/pipeline?issue=PAN-12');
    expect(screen.getByRole('heading', { name: 'sheet PAN-12' })).toBeInTheDocument();
  });

  it('Back from a timelapse without an issue returns to the project list (PAN-6709)', async () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/timelapse?project=overdeck');
    render(<MobileApp />);

    expect(await screen.findByRole('heading', { name: 'timelapse overdeck no-issue' })).toBeInTheDocument();
    act(() => {
      screen.getByRole('button', { name: 'Back' }).click();
    });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/timelapse');
    expect(screen.getByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
  });

  it('renders the What happened line for a notification URL with event and at', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/pipeline?issue=PAN-5&event=stopped&at=2026-11-13T19%3A43%3A00.000Z');
    render(<MobileApp />);

    expect(screen.getByTestId('mobile-issue-event')).toHaveTextContent('Agent stopped responding');
  });

  it('tapping Back from a notification-opened sheet leads to /m/pipeline with no event or at', () => {
    setSecureContext(false);
    window.history.replaceState(null, '', '/m/pipeline?issue=PAN-5&event=stopped&at=2026-11-13T19%3A43%3A00.000Z');
    render(<MobileApp />);

    act(() => {
      screen.getByRole('button', { name: 'Back' }).click();
    });
    expect(window.location.pathname).toBe('/m/pipeline');
    expect(window.location.search).toBe('');
  });
});

describe('MobileApp watermark and logo sting (PAN-5208)', () => {
  const native = globalThis as { __OVERDECK_NATIVE__?: boolean };

  beforeEach(() => {
    window.history.replaceState(null, '', '/m');
    useConnectionState.setState({ sessionAuthFailed: false });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });

  afterEach(() => {
    delete native.__OVERDECK_NATIVE__;
    sessionStorage.clear();
    window.history.replaceState(null, '', '/m');
  });

  it.each(['/m', '/m?tab=conversations', '/m/pipeline'])('renders the watermark outside main on %s', (path) => {
    window.history.replaceState(null, '', path);
    const { container } = render(<MobileApp />);
    const watermark = container.querySelector('[data-component="logo-watermark"]');
    expect(watermark).not.toBeNull();
    const main = container.querySelector('main');
    expect(main).not.toBeNull();
    expect(main?.contains(watermark)).toBe(false);
    expect(main?.classList.contains('overflow-y-auto')).toBe(true);
  });

  it.each(['/m?conversation=x', '/m/pipeline?issue=PAN-7'])('renders no watermark on the full-screen view %s', (path) => {
    window.history.replaceState(null, '', path);
    const { container } = render(<MobileApp />);
    expect(container.querySelector('[data-component="logo-watermark"]')).toBeNull();
  });

  it('plays the sting on the first plain /m load of the session', () => {
    sessionStorage.clear();
    const { container } = render(<MobileApp />);
    expect(container.querySelector('[data-component="logo-sting"]')).not.toBeNull();
    expect(sessionStorage.getItem('overdeck.logoSting.played')).toBe('1');
  });

  it('skips the sting on a deep-link open and still marks it played', () => {
    sessionStorage.clear();
    window.history.replaceState(null, '', '/m?conversation=x');
    const { container } = render(<MobileApp />);
    expect(container.querySelector('[data-component="logo-sting"]')).toBeNull();
    expect(sessionStorage.getItem('overdeck.logoSting.played')).toBe('1');
  });

  it('never plays the sting from MobileApp in the phone app', () => {
    sessionStorage.clear();
    native.__OVERDECK_NATIVE__ = true;
    const { container } = render(<MobileApp headerSlot={<button type="button">desk ▾</button>} />);
    expect(container.querySelector('[data-component="logo-sting"]')).toBeNull();
  });

  it('renders connectionNotice in flow, before main, on a full-screen conversation route (PAN-6644)', () => {
    window.history.replaceState(null, '', '/m?conversation=c1');
    render(<MobileApp connectionNotice={<p data-testid="notice">x</p>} />);
    const notice = screen.getByTestId('notice');
    const main = document.querySelector('main');
    expect(main).not.toBeNull();
    expect(notice.compareDocumentPosition(main!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('pads the full-screen notice for the top safe area, since no header renders above it there (PAN-6644 review)', () => {
    window.history.replaceState(null, '', '/m?conversation=c1');
    render(<MobileApp connectionNotice={<p data-testid="notice">x</p>} />);
    expect(screen.getByTestId('notice').parentElement).toHaveClass('pt-[env(safe-area-inset-top)]');
  });

  it('does not pad the notice on a non-full-screen route, since the header above it already pads the safe area', () => {
    window.history.replaceState(null, '', '/m');
    render(<MobileApp connectionNotice={<p data-testid="notice">x</p>} />);
    expect(screen.getByTestId('notice').parentElement).not.toHaveClass('pt-[env(safe-area-inset-top)]');
  });

  it('renders nothing extra without a connectionNotice prop', () => {
    window.history.replaceState(null, '', '/m?conversation=c1');
    const { container } = render(<MobileApp />);
    expect(container.querySelector('[data-testid="notice"]')).toBeNull();
  });
});

const CODE = `odp_${'ab12'.repeat(16)}`;

describe('MobileApp in the phone app (PAN-4837)', () => {
  const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
  const native = globalThis as { __OVERDECK_NATIVE__?: boolean };

  beforeEach(() => {
    window.history.replaceState(null, '', '/m');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    native.__OVERDECK_NATIVE__ = true;
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { register } });
    register.mockClear();
    vi.stubEnv('DEV', false);
  });

  afterEach(() => {
    delete native.__OVERDECK_NATIVE__;
    vi.unstubAllEnvs();
    useConnectionState.setState({ sessionAuthFailed: false });
  });

  it('never shows the PWA pair screen, even when the session mint failed', () => {
    useConnectionState.setState({ sessionAuthFailed: true });
    render(<MobileApp />);
    expect(screen.queryByRole('heading', { name: 'Pair this phone' })).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Phone sections' })).toBeInTheDocument();
  });

  it('renders headerSlot in place of the install control and registers no service worker', () => {
    window.history.replaceState(null, '', '/m?tab=home');
    render(<MobileApp headerSlot={<button type="button">desk ▾</button>} />);
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: vi.fn(async () => {}) });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(screen.getByRole('button', { name: 'desk ▾' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install app' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Setup hints' })).not.toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });
});

describe('parsePairingInput', () => {
  const origin = 'https://desk.ts.net';

  it('accepts a bare code and a same-origin link', () => {
    expect(parsePairingInput(CODE, origin)).toEqual({ credential: CODE });
    expect(parsePairingInput(`  https://desk.ts.net/m#pair=${CODE} `, origin)).toEqual({ credential: CODE });
  });

  it('rejects a link for another origin and garbage', () => {
    expect(parsePairingInput(`https://other.ts.net/m#pair=${CODE}`, origin)).toEqual({
      error: 'This code is for https://other.ts.net. Open Overdeck at that address instead.',
    });
    expect(parsePairingInput('hello', origin)).toEqual({ error: 'That is not an Overdeck pairing code.' });
  });
});

describe('MobilePairScreen', () => {
  let replaceState: ReturnType<typeof vi.spyOn>;
  const reload = vi.fn();
  const originalLocation = window.location;

  beforeEach(() => {
    replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    reload.mockClear();
    decodeQr.mockReset().mockReturnValue(null);
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: originalLocation.origin, reload },
    });
  });

  afterEach(() => {
    replaceState.mockRestore();
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'videoWidth');
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'videoHeight');
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('hands a pasted link to the bootstrap', () => {
    render(<MobilePairScreen />);
    fireEvent.change(screen.getByLabelText('Pairing link'), { target: { value: `${originalLocation.origin}/m#pair=${CODE}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(replaceState).toHaveBeenCalledWith(null, '', `/m#pair=${CODE}`);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('falls back to pasting when the camera is unavailable', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => { throw new Error('denied'); }) },
    });
    render(<MobilePairScreen />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Scan pairing code' }));
    });
    expect(screen.getByText('Camera is not available. Paste the pairing link instead.')).toBeInTheDocument();
    const input = screen.getByLabelText('Pairing link');
    fireEvent.change(input, { target: { value: 'typed' } });
    expect(input).toHaveValue('typed');
  });

  it('pairs from a scanned code and stops the camera', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    // happy-dom accepts only a real MediaStream here.
    vi.spyOn(HTMLMediaElement.prototype, 'srcObject', 'set').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
    // happy-dom has no video dimensions.
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 2 });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 2 });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 }),
    } as unknown as CanvasRenderingContext2D);
    decodeQr.mockReturnValueOnce(null).mockReturnValue({ data: `${originalLocation.origin}/m#pair=${CODE}` });

    render(<MobilePairScreen />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Scan pairing code' }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(replaceState).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(replaceState).toHaveBeenCalledWith(null, '', `/m#pair=${CODE}`);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalled();
  });
});

describe('MobileApp new-build banner (PAN-5236)', () => {
  const native = globalThis as { __OVERDECK_NATIVE__?: boolean };

  beforeEach(() => {
    window.history.replaceState(null, '', '/m');
    useConnectionState.setState({ sessionAuthFailed: false });
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });

  afterEach(() => {
    delete native.__OVERDECK_NATIVE__;
    window.history.replaceState(null, '', '/m');
  });

  function banner() {
    return document.querySelector('[data-component="new-build-banner"]');
  }

  it('renders on the web shell list screen with safeAreaTop', () => {
    const { container } = render(<MobileApp />);
    const el = container.querySelector('[data-component="new-build-banner"]');
    expect(el).not.toBeNull();
    expect(el?.getAttribute('data-safe-area-top')).toBe('true');
  });

  it('renders on a full-screen conversation route', () => {
    window.history.replaceState(null, '', '/m?conversation=x');
    render(<MobileApp />);
    expect(banner()).not.toBeNull();
  });

  it('renders none in the native phone app', () => {
    native.__OVERDECK_NATIVE__ = true;
    render(<MobileApp />);
    expect(banner()).toBeNull();
  });
});
