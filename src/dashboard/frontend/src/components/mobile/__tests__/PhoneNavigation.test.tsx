/** PAN-7945: the four tabs, the addresses from before them, and what Back restores. */
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MobileApp from '../MobileApp';
import { mobilePath, navigateMobilePath, parentPath, PHONE_HOME_PATH, routeOfPath } from '../mobileNavigation';
import type { PhoneCapabilities } from '../phoneCapabilities';
import { useConnectionState } from '../../../lib/connectionState';

/** A list of twenty rows; the row it opens is named by its id, as in the real lists. */
const rows = vi.hoisted(() => ({ order: Array.from({ length: 20 }, (_, i) => `r${i}`) }));
const List = ({ name, attribute, onOpen }: { name: string; attribute: string; onOpen: (id: string) => void }) => (
  <ul aria-label={name}>
    {rows.order.map((id) => (
      <li key={id} {...{ [attribute]: id }}>
        <button type="button" onClick={() => onOpen(id)}>{`${name} ${id}`}</button>
      </li>
    ))}
  </ul>
);
const Page = ({ name, onBack }: { name: string; onBack: () => void }) => (
  <div>
    <h2>{name}</h2>
    <button type="button" onClick={onBack}>Leave</button>
  </div>
);
vi.mock('../../EventRouter', () => ({ EventRouter: () => null }));
vi.mock('../NetworkLine', () => ({ NetworkLine: () => null }));
vi.mock('../../NewBuildBanner', () => ({ NewBuildBanner: () => null }));
vi.mock('../../push/TurnOnNotificationsButton', () => ({ TurnOnNotificationsButton: () => null }));
vi.mock('../../../lib/notificationPause', async (original) => ({ ...(await original<object>()), useNotificationPauseSync: () => {} }));
vi.mock('../../../lib/toApprove', async (original) => {
  const module = await original<typeof import('../../../lib/toApprove')>();
  return { ...module, useToApprove: () => ({ feed: { ...module.EMPTY_TO_APPROVE, othersCanWrite: true }, loaded: true }) };
});
vi.mock('../MobileNeedsYou', () => ({ MobileNeedsYou: ({ subjectId }: { subjectId: string | null }) => <h2>{`needs you ${subjectId}`}</h2> }));
vi.mock('../MobileToApprove', () => ({ MobileToApprove: ({ entryId }: { entryId: string | null }) => <h2>{`to approve ${entryId}`}</h2> }));
vi.mock('../MobileUsage', () => ({ MobileUsage: () => <h2>usage</h2> }));
vi.mock('../MobileConversations', () => ({
  MobileConversations: ({ conversationId, onOpen, onBack }: { conversationId: string | null; onOpen: (id: string) => void; onBack: () => void }) =>
    conversationId === null
      ? <List name="chat" attribute="data-conversation-name" onOpen={onOpen} />
      : <Page name={`conversation ${conversationId}`} onBack={onBack} />,
}));
vi.mock('../MobilePipeline', () => ({ MobilePipeline: ({ onOpen }: { onOpen: (id: string) => void }) => <List name="issue" attribute="data-issue-id" onOpen={onOpen} /> }));
vi.mock('../MobileIssueSheet', () => ({
  MobileIssueSheet: ({ issueId, event, onBack }: { issueId: string; event: { kind: string } | null; onBack: () => void }) =>
    <Page name={`issue sheet ${issueId} ${event?.kind ?? ''}`.trim()} onBack={onBack} />,
}));
vi.mock('../browser/MobileBrowserFloat', () => ({ MobileBrowserFloat: () => null }));
vi.mock('../browser/MobileBrowserScreen', () => ({
  MobileBrowserScreen: ({ tabId, owner, onBack }: { tabId: string | null; owner: { kind: string } | null; onBack: () => void }) =>
    <Page name={tabId ? `browser tab ${tabId}` : `browser tabs ${owner?.kind ?? 'all'}`} onBack={onBack} />,
}));
vi.mock('../../signIn/SignInScreen', () => ({ default: ({ groupId, onClose }: { groupId: string; onClose: () => void }) => <Page name={`sign-in ${groupId}`} onBack={onClose} /> }));
vi.mock('../timelapse/MobileTimelapseScreen', () => ({ default: ({ onBack }: { onBack: () => void }) => <Page name="timelapse" onBack={onBack} /> }));
vi.mock('../timelapse/MobileTimelapseProjects', () => ({ MobileTimelapseProjects: () => <h2>timelapse projects</h2> }));

const address = () => `${window.location.pathname}${window.location.search}`;
const press = (name: string | RegExp) => act(() => screen.getByRole('button', { name, exact: true }).click());
const tab = (name: string) => within(screen.getByRole('navigation', { name: 'Phone sections' })).getByRole('button', { name });
const openTab = (name: string) => act(() => tab(name).click());
const currentTab = () => within(screen.getByRole('navigation', { name: 'Phone sections' })).getAllByRole('button').find((b) => b.ariaCurrent === 'page' || b.getAttribute('aria-current') === 'page')?.textContent;
const main = () => document.querySelector('main')!;

function show(capabilities?: PhoneCapabilities) {
  return renderBare(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MobileApp capabilities={capabilities} />
    </QueryClientProvider>,
  );
}

/** The app is not running: a new window opens the address. */
function openCold(path: string, capabilities?: PhoneCapabilities) {
  cleanup();
  sessionStorage.clear();
  window.history.pushState(null, '', path);
  return show(capabilities);
}

/** The app runs, and a notification loads its page again at the address, as the phone app and the service worker do. */
function openWarm(path: string, capabilities?: PhoneCapabilities) {
  act(() => void window.dispatchEvent(new Event('pagehide')));
  cleanup();
  window.history.pushState(null, '', path);
  return show(capabilities);
}

const fetchMock = vi.fn(async () => new Response('null', { status: 404 }));

beforeEach(() => {
  rows.order = Array.from({ length: 20 }, (_, i) => `r${i}`);
  localStorage.clear();
  sessionStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  useConnectionState.setState({ sessionAuthFailed: false });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Every address a machine, a notification or a page has sent before the four tabs: its screen, and where Back leads. */
const LINKS: ReadonlyArray<[path: string, heading: string, up: string]> = [
  ['/m', 'needs you null', '/m?tab=home'],
  ['/m?subject=conv.with.dots', 'needs you conv.with.dots', '/m?tab=home'],
  ['/m?tab=to-approve', 'to approve null', '/m?tab=home'],
  ['/m?tab=to-approve&entry=m-1', 'to approve m-1', '/m?tab=home'],
  ['/m?conversation=42', 'conversation 42', '/m?tab=conversations'],
  ['/m?tab=usage', 'usage', '/m?tab=tools'],
  ['/m?tab=projects&project=overdeck', 'overdeck', '/m?tab=projects'],
  ['/m/pipeline?issue=PAN-5', 'issue sheet PAN-5', '/m/pipeline'],
  ['/m/pipeline?issue=PAN-5&event=stopped&at=2026-11-13T19%3A43%3A00.000Z', 'issue sheet PAN-5 stopped', '/m/pipeline'],
  ['/m/browser', 'browser tabs all', '/m?tab=tools'],
  ['/m/browser?issue=PAN-5', 'browser tabs issue', '/m/browser'],
  ['/m/browser?tab=t1', 'browser tab t1', '/m/browser'],
  ['/m/browser?signIn=sign-in%3APAN-7&tab=t1', 'sign-in sign-in:PAN-7', '/m'],
  ['/m/timelapse', 'timelapse projects', '/m/pipeline'],
  ['/m/timelapse?project=overdeck', 'timelapse', '/m/timelapse'],
  ['/m/timelapse?workspace=w-1&issue=PAN-12', 'timelapse', '/m/pipeline?issue=PAN-12'],
];

/** Back in the header, or on a full-screen page. */
const goBack = () => press(screen.queryByRole('navigation') && screen.queryByRole('button', { name: 'Back' }) ? 'Back' : 'Leave');

describe('links from before the four tabs', () => {
  it.each(LINKS)('%s opens cold, and Back goes up', async (path, heading, up) => {
    openCold(path);
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(address()).toBe(path);
    expect(parentPath(routeOfPath(path))).toBe(up);
    goBack();
    await waitFor(() => expect(address()).toBe(up));
  });

  it.each(LINKS)('%s reaches the running phone, and Back returns to the tab it was on', async (path, heading) => {
    openCold('/m?tab=conversations');
    main().scrollTop = 300;
    fireEvent.scroll(main());
    openWarm(path);
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    goBack();
    await waitFor(() => expect(address()).toBe('/m?tab=conversations'));
    expect(currentTab()).toBe('Chats');
    expect(main().scrollTop).toBe(300);
  });

  it('a sign-in link wins over a browser tab', () => {
    expect(routeOfPath('/m/browser?tab=t1&signIn=g')).toMatchObject({ browserSignIn: 'g' });
    expect(routeOfPath('/m/browser?tab=t1&signIn=g').browserTabId).toBeUndefined();
  });

  it('reads back every address it writes', () => {
    expect(routeOfPath('/m?tab=needs-you')).toEqual(routeOfPath('/m'));
    for (const [path] of LINKS.filter(([link]) => !link.includes('&tab='))) expect(mobilePath(routeOfPath(path))).toBe(path);
  });
});

describe('a link that names nothing', () => {
  it.each([
    '/m?tab=launch-missiles', '/m?tab=new&prompt=delete%20it', '/m/unknown', '/m/unknown?conversation=42&subject=a', '/m/start?issue=PAN-1',
  ])('%s opens Home and starts nothing', async (path) => {
    openCold(path);
    expect(screen.getByRole('list', { name: 'Your work' })).toBeInTheDocument();
    expect(currentTab()).toBe('Home');
    await act(async () => {});
    expect(fetchMock.mock.calls.filter((call) => ((call as unknown[])[1] as RequestInit | undefined)?.method?.match(/post|put|delete|patch/i))).toEqual([]);
  });

  it('cannot change the machine', () => {
    openCold('/m?tab=usage&machine=env-b', { machineLabel: 'desk', machineKey: 'env-a' });
    expect(screen.getByText('desk')).toBeInTheDocument();
    expect((window.history.state as { phone: { machine: string } }).phone.machine).toBe('env-a');
  });
});

describe('the history of a tab', () => {
  it('Back returns to the scroll position and to the row that was opened, also when the order changed', async () => {
    openCold('/m?tab=conversations');
    main().scrollTop = 450;
    fireEvent.scroll(main());
    press('chat r9');
    expect(screen.getByRole('heading', { name: 'conversation r9' })).toBeInTheDocument();
    expect(main().scrollTop).toBe(0);
    rows.order = ['new', ...rows.order];
    press('Leave');
    await waitFor(() => expect(address()).toBe('/m?tab=conversations'));
    expect(main().scrollTop).toBe(450);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'chat r9' }));
  });

  it('a page belongs to the tab it was opened from', async () => {
    openCold('/m/pipeline');
    act(() => navigateMobilePath('/m?conversation=7'));
    expect(screen.getByRole('heading', { name: 'conversation 7' })).toBeInTheDocument();
    press('Leave');
    await waitFor(() => expect(address()).toBe('/m/pipeline'));
    expect(currentTab()).toBe('Projects');
  });

  it('a tab opens where it was left, its Back stays in the tab, and a second press goes to its first screen', async () => {
    openCold('/m?tab=tools');
    press(/^Usage/);
    openTab('Chats');
    openTab('Tools');
    expect(address()).toBe('/m?tab=usage');
    press('Back');
    await waitFor(() => expect(address()).toBe('/m?tab=tools'));
    press(/^Usage/);
    openTab('Tools');
    expect(address()).toBe('/m?tab=tools');
  });

  it('the browser’s own Back walks the tabs in the order of time', async () => {
    openCold('/m?tab=home');
    openTab('Tools');
    openTab('Projects');
    act(() => window.history.back());
    await waitFor(() => expect(currentTab()).toBe('Tools'));
    act(() => window.history.back());
    await waitFor(() => expect(currentTab()).toBe('Home'));
  });

  it('a page a link opened is not opened again by the next Back', async () => {
    openCold('/m?conversation=42');
    press('Leave');
    expect(address()).toBe('/m?tab=conversations');
    openTab('Tools');
    act(() => window.history.back());
    await waitFor(() => expect(address()).toBe('/m?tab=conversations'));
  });

  it('never shows a page of another machine: Back into its history opens Home of this one', async () => {
    const a: PhoneCapabilities = { machineLabel: 'desk', machineKey: 'env-a' };
    const b: PhoneCapabilities = { machineLabel: 'desk', machineKey: 'env-b' };
    openCold('/m?tab=conversations', a);
    press('chat r3');
    openWarm('/m?subject=s-1', b);
    expect(screen.getByRole('heading', { name: 'needs you s-1' })).toBeInTheDocument();
    act(() => window.history.back());
    await waitFor(() => expect(address()).toBe(PHONE_HOME_PATH));
    expect(screen.queryByRole('heading', { name: 'conversation r3' })).toBeNull();
    openTab('Chats');
    expect(address()).toBe('/m?tab=conversations');
  });

  it('keeps ids and addresses only, never the words on the screen', () => {
    openCold('/m?tab=conversations');
    press('chat r9');
    expect(sessionStorage.getItem('overdeck.phoneHistory')).toContain('r9');
    expect(sessionStorage.getItem('overdeck.phoneHistory')).not.toContain('chat r9');
  });

  it('works without storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    openCold('/m?tab=conversations');
    press('chat r9');
    press('Leave');
    await waitFor(() => expect(address()).toBe('/m?tab=conversations'));
    vi.restoreAllMocks();
  });
});
