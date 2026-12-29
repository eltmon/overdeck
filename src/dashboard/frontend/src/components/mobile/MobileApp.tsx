/**
 * MobileApp — the phone shell at `/m` (PAN-2355).
 *
 * D-3 Deep links are query parameters on `/m`, never path segments: the static
 *     server 404s a missing path with a file extension, so an id with a dot in
 *     a segment would break. `readMobileRoute` reads:
 *       /m                       → Needs-you list
 *       /m?subject=<id>          → Needs-you list with that subject's card open
 *       /m?tab=to-approve        → messages of other people that wait for the owner (PAN-7881)
 *       /m?tab=to-approve&entry=<id> → that list with that message marked
 *       /m?tab=conversations     → conversation list
 *       /m?tab=usage             → plan usage, read-only (PAN-6058)
 *       /m?conversation=<id>     → that conversation, full screen
 *       /m/pipeline              → pipeline board (PAN-4661)
 *       /m/pipeline?issue=<id>   → that issue's read-only sheet, full screen
 *       /m/pipeline?issue=<id>&event=<kind>&at=<iso> → that issue's sheet with
 *         its What happened line (PAN-5219)
 *       /m/browser               → browser tab list, every owner (PAN-6051)
 *       /m/browser?conversation=<name> / ?issue=<id> → that owner's tabs
 *       /m/browser?tab=<tabId>   → that tab, full screen
 *       /m/browser?signIn=<id>   → the sign-in pages of that Needs-you entry, full
 *         screen (PAN-7797); `signIn` wins over `tab`, and Back returns to Needs you
 *       /m/timelapse             → the projects with a codebase timelapse (PAN-6709)
 *       /m/timelapse?project=<key>[&issue=<id>] → that project's timelapse, full screen
 *       /m/timelapse?workspace=<id>[&issue=<id>] → that workspace's timelapse, full
 *         screen; `workspace` wins over `project`, and `issue` is the sheet Back returns to
 *     `pipeline`, `browser` and `timelapse` are fixed path segments (no dot, no extension),
 *     so PAN-2355 D-3 still holds: ids stay in the query.
 * D-4 A standalone branch, lazy-loaded from App.tsx, with no desktop chrome
 *     (no Sidebar, Stage, terminals or dialog host). The desktop bundle gains
 *     only the lazy import.
 * D-6 The service worker is registered only from here, once on mount, in a
 *     secure production context. A failure logs one warning and never blocks
 *     the shell. PAN-2354's notifications control registers the same script
 *     and scope, so the two registrations stay idempotent.
 */
import { type ReactNode, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Gauge, Globe, Inbox, ListOrdered, type LucideIcon, MailCheck, MessageSquare, Settings } from 'lucide-react';
import { parsePhoneIssueEvent, phoneIssueSheetPath, type BrowserTabOwner, type PhoneIssueEvent } from '@overdeck/contracts';
import { EventRouter } from '../EventRouter';
import { NewBuildBanner } from '../NewBuildBanner';
import { useConnectionState } from '../../lib/connectionState';
import { isNativeShell } from '../../lib/nativeShell';
import { useNotificationPauseSync } from '../../lib/notificationPause';
import { showsToApprove, useToApprove } from '../../lib/toApprove';
import { useVisualViewportVars } from '../../lib/visualViewport';
import { MobileNeedsYou } from './MobileNeedsYou';
import { MobileToApprove } from './MobileToApprove';
import { MobileConversations } from './MobileConversations';
import { LogoWatermark, MobileEmptyState, MobileScreenHeader, OverdeckLockup } from './brand';
import { LogoSting } from './LogoSting';
import { NetworkLine } from './NetworkLine';
import { MobileHintsBanner, MobileSettingsSheet, useInstallPrompt } from './MobileChrome';
import { useMobileAppearance } from './useMobileAppearance';
import { MobileIssueSheet } from './MobileIssueSheet';
import { MobilePairScreen } from './MobilePairScreen';
import { MobilePipeline } from './MobilePipeline';
import { MobileSettingsLinkProvider } from './MobileSettingsLink';
import { MobileUsage } from './MobileUsage';
import { MobileBrowserScreen } from './browser/MobileBrowserScreen';
import { MobileBrowserLinkProvider } from './browser/mobileLinkActions';
import { MobileBrowserFloat } from './browser/MobileBrowserFloat';
import { mobileBrowserPath, mobileSignInPath, mobileTimelapsePath, navigateMobilePath, type MobileTimelapseTarget } from './mobileNavigation';
import { MobileTimelapseEntryRow } from './timelapse/MobileTimelapseEntryRow';
import { MobileTimelapseProjects } from './timelapse/MobileTimelapseProjects';
import { installUrlParsePolyfill } from '../../lib/parseUrl';
import { type PhoneCapabilities, PhoneCapabilitiesContext } from './phoneCapabilities';

// PAN-6051: the /m PWA on iOS before 18 has no URL.parse, which shared frontend code calls.
installUrlParsePolyfill();

// PAN-6709 D16: the player loads only when a timelapse opens, never in the /m start-up bundle.
const MobileTimelapseScreen = lazy(() => import('./timelapse/MobileTimelapseScreen'));
const SignInScreen = lazy(() => import('../signIn/SignInScreen'));

export type MobileTab = 'needs-you' | 'to-approve' | 'conversations' | 'pipeline' | 'browser' | 'usage' | 'timelapse';

export interface MobileRoute {
  tab: MobileTab;
  subjectId: string | null;
  conversationId: string | null;
  issueId: string | null;
  /** PAN-7881: the message to mark; set only on the To approve tab. */
  entryId?: string | null;
  /** PAN-5219: the notification event the sheet opened from, when any. */
  issueEvent?: { kind: PhoneIssueEvent; at: string | null };
  /** PAN-6051: the browser tab shown full screen; set only on the browser tab. */
  browserTabId?: string | null;
  /** PAN-6051: the owner the browser tab list is filtered to; set only on the browser tab. */
  browserOwner?: BrowserTabOwner | null;
  /** PAN-7797: the Needs-you entry whose sign-in pages show full screen; set only on the browser tab. */
  browserSignIn?: string;
  /** PAN-6709 D3: the timelapse shown full screen; set only on the timelapse tab, null for the project list. */
  timelapseTarget?: MobileTimelapseTarget | null;
  /** PAN-6709 D3: the issue sheet a timelapse was opened from; set only on the timelapse tab. */
  timelapseIssueId?: string | null;
}

// D-4661-3: a pipeline pathname decides the tab and ignores every other query
// parameter; otherwise the existing rules apply, with issueId always null.
export function readMobileRoute(search: string, pathname = '/m'): MobileRoute {
  const params = new URLSearchParams(search);
  if (pathname === '/m/timelapse' || pathname === '/m/timelapse/') {
    const workspace = params.get('workspace') || null;
    const project = params.get('project') || null;
    const timelapseTarget: MobileTimelapseTarget | null = workspace
      ? { kind: 'workspace', workspaceId: workspace }
      : project ? { kind: 'project', projectKey: project } : null;
    const issue = params.get('issue') || null;
    const timelapseIssueId = timelapseTarget && issue ? issue.toUpperCase() : null;
    return { tab: 'timelapse', subjectId: null, conversationId: null, issueId: null, timelapseTarget, timelapseIssueId };
  }
  if (pathname === '/m/pipeline' || pathname === '/m/pipeline/') {
    const issueId = params.get('issue') || null;
    const kind = parsePhoneIssueEvent(params.get('event'));
    const issueEvent = issueId && kind ? { kind, at: params.get('at') || null } : undefined;
    return { tab: 'pipeline', issueId, subjectId: null, conversationId: null, issueEvent };
  }
  if (pathname === '/m/browser' || pathname === '/m/browser/') {
    const browserSignIn = params.get('signIn');
    if (browserSignIn) return { tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserSignIn };
    const browserTabId = params.get('tab') || null;
    const conversation = params.get('conversation') || null;
    const issue = params.get('issue') || null;
    const browserOwner: BrowserTabOwner | null =
      browserTabId !== null ? null : conversation ? { kind: 'conversation', name: conversation } : issue ? { kind: 'issue', issueId: issue.toUpperCase() } : null;
    return { tab: 'browser', subjectId: null, conversationId: null, issueId: null, browserTabId, browserOwner };
  }
  const conversationId = params.get('conversation') || null;
  if (conversationId) return { tab: 'conversations', subjectId: null, conversationId, issueId: null };
  if (params.get('tab') === 'conversations') return { tab: 'conversations', subjectId: null, conversationId: null, issueId: null };
  if (params.get('tab') === 'to-approve') return { tab: 'to-approve', subjectId: null, conversationId: null, issueId: null, entryId: params.get('entry') || null };
  if (params.get('tab') === 'usage') return { tab: 'usage', subjectId: null, conversationId: null, issueId: null };
  return { tab: 'needs-you', subjectId: params.get('subject') || null, conversationId: null, issueId: null };
}

function mobilePath(route: MobileRoute): string {
  if (route.tab === 'pipeline') {
    if (!route.issueId) return '/m/pipeline';
    return phoneIssueSheetPath(route.issueId, route.issueEvent?.at ? { kind: route.issueEvent.kind, at: route.issueEvent.at } : null);
  }
  if (route.tab === 'browser' && route.browserSignIn) return mobileSignInPath(route.browserSignIn);
  if (route.tab === 'browser') return mobileBrowserPath(route.browserTabId ?? null, route.browserOwner ?? null);
  if (route.tab === 'timelapse') return mobileTimelapsePath(route.timelapseTarget ?? null, route.timelapseIssueId ?? null);
  const params = new URLSearchParams();
  if (route.conversationId) params.set('conversation', route.conversationId);
  else if (route.tab === 'conversations') params.set('tab', 'conversations');
  else if (route.tab === 'usage') params.set('tab', 'usage');
  else if (route.tab === 'to-approve') {
    params.set('tab', 'to-approve');
    if (route.entryId) params.set('entry', route.entryId);
  }
  else if (route.subjectId) params.set('subject', route.subjectId);
  const search = params.toString();
  return `/m${search ? `?${search}` : ''}`;
}

function navigateMobile(route: MobileRoute): void {
  const path = mobilePath(route);
  if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function useMobileRoute(): MobileRoute {
  const [route, setRoute] = useState(() => readMobileRoute(window.location.search, window.location.pathname));
  useEffect(() => {
    const onPopState = () => setRoute(readMobileRoute(window.location.search, window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return route;
}

function useServiceWorkerRegistration(): void {
  useEffect(() => {
    // The phone app (PAN-4837) is a native shell: no service worker.
    if (isNativeShell() || !window.isSecureContext || !('serviceWorker' in navigator) || import.meta.env.DEV) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err: unknown) => {
      console.warn('[mobile] service worker registration failed', err);
    });
  }, []);
}

const TABS: ReadonlyArray<{ tab: MobileTab; label: string; icon: LucideIcon }> = [
  { tab: 'needs-you', label: 'Needs you', icon: Inbox },
  { tab: 'to-approve', label: 'To approve', icon: MailCheck },
  { tab: 'conversations', label: 'Conversations', icon: MessageSquare },
  { tab: 'pipeline', label: 'Pipeline', icon: ListOrdered },
  { tab: 'browser', label: 'Browser', icon: Globe },
  { tab: 'usage', label: 'Usage', icon: Gauge },
];

/**
 * `headerSlot`: in the phone app (PAN-4837 D-9) the header renders it in place
 * of the Settings button (PAN-5208 D-7); the PWA ignores it.
 * `capabilities`: the phone app's machine label and native functions (PAN-6051 D-13); the PWA passes none.
 * `connectionNotice`: an in-flow banner rendered above the scroll area regardless
 * of `fullScreen` (PAN-6644 WI-7); the phone app's shell passes its dial-error notice.
 */
export default function MobileApp({ headerSlot, capabilities, connectionNotice }: { headerSlot?: ReactNode; capabilities?: PhoneCapabilities; connectionNotice?: ReactNode } = {}) {
  const native = isNativeShell();
  const route = useMobileRoute();
  const sessionAuthFailed = useConnectionState((s) => s.sessionAuthFailed);
  const hasSnapshot = useConnectionState((s) => s.hasSnapshot);
  const { feed: toApprove } = useToApprove();
  // PAN-5208 D-10: a deep-link open (read once, from the first route) skips the logo sting.
  const [initialDeepLink] = useState(() => route.subjectId !== null || route.conversationId !== null || route.issueId !== null || Boolean(route.entryId) || Boolean(route.browserTabId) || Boolean(route.browserSignIn) || Boolean(route.timelapseTarget));
  useServiceWorkerRegistration();
  useVisualViewportVars();
  useNotificationPauseSync(); // PAN-6264 D-11
  // The /m web shell's System/Light/Dark (PAN-5208 D-6); a no-op in the phone app.
  useMobileAppearance();
  // Once, from the first render: the install event fires only near page load.
  const installPrompt = useInstallPrompt();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const openConversation = useCallback((id: string) => {
    navigateMobile({ tab: 'conversations', subjectId: null, conversationId: id, issueId: null });
  }, []);
  const closeConversation = useCallback(() => {
    navigateMobile({ tab: 'conversations', subjectId: null, conversationId: null, issueId: null });
  }, []);
  const openIssue = useCallback((id: string) => {
    navigateMobile({ tab: 'pipeline', subjectId: null, conversationId: null, issueId: id });
  }, []);
  const closeIssue = useCallback(() => {
    navigateMobile({ tab: 'pipeline', subjectId: null, conversationId: null, issueId: null });
  }, []);
  // PAN-6051: the list a tab was opened from, so Back returns to it.
  const browserListOwner = useRef<BrowserTabOwner | null>(null);
  useEffect(() => {
    if (route.tab === 'browser' && !route.browserTabId) browserListOwner.current = route.browserOwner ?? null;
  }, [route]);
  const openBrowserTab = (tabId: string) => navigateMobilePath(mobileBrowserPath(tabId));
  // PAN-7797: a sign-in opens from Needs you, so leaving it goes back there.
  const closeSignIn = () => navigateMobile({ tab: 'needs-you', subjectId: null, conversationId: null, issueId: null });
  const closeBrowserTab = () => navigateMobilePath(mobileBrowserPath(null, browserListOwner.current));
  // PAN-6709 D14: Back returns to the issue sheet the timelapse was opened from, else to the project list.
  const closeTimelapse = () =>
    navigateMobilePath(route.timelapseIssueId ? phoneIssueSheetPath(route.timelapseIssueId) : mobileTimelapsePath(null));

  // D-4661-9: an open conversation or an open issue sheet is full screen, like
  // the shell header and tab bar hide for either.
  const fullScreen = (route.tab === 'conversations' && route.conversationId !== null)
    || (route.tab === 'pipeline' && route.issueId !== null)
    || (route.tab === 'browser' && (Boolean(route.browserTabId) || Boolean(route.browserSignIn)))
    || (route.tab === 'timelapse' && Boolean(route.timelapseTarget));

  return (
    // app-viewport-shell: pinned to the visual viewport (PAN-5585), so the
    // shell never makes the document overflow and the iOS keyboard never
    // pushes the header off-screen.
    <PhoneCapabilitiesContext.Provider value={capabilities ?? null}>
    <MobileSettingsLinkProvider openSettingsSheet={native ? undefined : () => setSettingsOpen(true)}>
    <MobileBrowserLinkProvider>
    <div data-component="mobile-app" className="app-viewport-shell flex flex-col bg-background text-foreground">
      <EventRouter />
      {sessionAuthFailed && !native ? (
        <MobilePairScreen />
      ) : (
        <>
          {/* PAN-5236: the web /m shell only — the phone app's bundle cannot be reloaded to update (D-8). */}
          {!native && <NewBuildBanner safeAreaTop />}
          {!fullScreen && (
            <MobileScreenHeader
              leading={<OverdeckLockup className="h-6" />}
              trailing={
                native ? (
                  // The phone app's machine button, sized up to the phone's 44 px tap target.
                  <div className="flex items-center gap-2 [&_button]:min-h-11 [&_button]:min-w-11">{headerSlot}</div>
                ) : (
                  <button
                    type="button"
                    aria-label="Settings"
                    onClick={() => setSettingsOpen(true)}
                    className="-mr-2 flex min-h-11 min-w-11 items-center justify-center text-muted-foreground active:text-foreground"
                  >
                    <Settings className="h-5 w-5" aria-hidden />
                  </button>
                )
              }
            />
          )}
          {/* PAN-7408: the machine is offline or saves data. */}
          {!fullScreen && <NetworkLine />}
          {!native && !fullScreen && <MobileHintsBanner prompt={installPrompt} />}
          {/* PAN-6644 review fix: on a full-screen route MobileScreenHeader does not
              render, so the notice is the first in-flow child and needs its own
              top safe-area padding; the non-full-screen header already pads it. */}
          {connectionNotice ? (
            <div className={fullScreen ? 'pt-[env(safe-area-inset-top)]' : undefined}>{connectionNotice}</div>
          ) : null}
          {/* D-14: the watermark sits behind the scroller; main stays the scroll container (MobileNeedsYou scrolls via closest('main')). */}
          <div className="relative min-h-0 flex-1">
            {!fullScreen && <LogoWatermark />}
            <main className="relative h-full overflow-y-auto">
              {route.tab === 'needs-you' ? (
                <MobileNeedsYou subjectId={route.subjectId} />
              ) : route.tab === 'to-approve' ? (
                <MobileToApprove entryId={route.entryId ?? null} />
              ) : route.tab === 'conversations' ? (
                <MobileConversations
                  conversationId={route.conversationId}
                  onOpen={openConversation}
                  onBack={closeConversation}
                />
              ) : route.tab === 'usage' ? (
                <MobileUsage />
              ) : route.tab === 'browser' && route.browserSignIn ? (
                <Suspense fallback={<MobileEmptyState title="Loading the sign-in…" />}>
                  <SignInScreen key={route.browserSignIn} groupId={route.browserSignIn} onClose={closeSignIn} />
                </Suspense>
              ) : route.tab === 'browser' ? (
                <MobileBrowserScreen
                  tabId={route.browserTabId ?? null}
                  owner={route.browserOwner ?? null}
                  onOpen={openBrowserTab}
                  onBack={closeBrowserTab}
                />
              ) : route.tab === 'timelapse' ? (
                route.timelapseTarget ? (
                  <Suspense fallback={<MobileEmptyState title="Loading timelapse…" />}>
                    <MobileTimelapseScreen
                      target={route.timelapseTarget}
                      issueId={route.timelapseIssueId ?? null}
                      onBack={closeTimelapse}
                    />
                  </Suspense>
                ) : (
                  <MobileTimelapseProjects
                    onOpen={(key) => navigateMobilePath(mobileTimelapsePath({ kind: 'project', projectKey: key }))}
                  />
                )
              ) : route.issueId ? (
                <MobileIssueSheet issueId={route.issueId} event={route.issueEvent ?? null} onBack={closeIssue} />
              ) : (
                <>
                  {/* PAN-6709 D4a: the timelapse's entry point, above the unchanged pipeline list. */}
                  <MobileTimelapseEntryRow onOpen={() => navigateMobilePath(mobileTimelapsePath(null))} />
                  <MobilePipeline onOpen={openIssue} />
                </>
              )}
            </main>
          </div>
          {!fullScreen && (
            <nav
              aria-label="Phone sections"
              className="flex shrink-0 border-t border-border bg-card pb-[env(safe-area-inset-bottom)]"
            >
              {TABS.filter(({ tab }) => tab !== 'to-approve' || route.tab === tab || showsToApprove(toApprove)).map(({ tab, label, icon: Icon }) => {
                // PAN-6709 D3: the timelapse has no tab of its own; it belongs to Pipeline.
                const waiting = tab === 'to-approve' ? toApprove.entries.length : 0;
                const current = route.tab === tab || (tab === 'pipeline' && route.tab === 'timelapse');
                return (
                  <button
                    key={tab}
                    type="button"
                    aria-current={current ? 'page' : undefined}
                    aria-label={tab === 'to-approve' ? `${label}, ${waiting} waiting` : undefined}
                    onClick={() => navigateMobile({ tab, subjectId: null, conversationId: null, issueId: null })}
                    className={`flex min-h-14 min-w-11 flex-auto flex-col items-center justify-center gap-0.5 whitespace-nowrap text-[11px] ${
                      current ? 'font-medium text-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    <span className="relative">
                      <Icon className="h-5 w-5" aria-hidden />
                      {tab === 'to-approve' && (
                        <span data-testid="mobile-to-approve-count" className={`absolute -top-1 left-full ml-0.5 text-[11px] font-medium tabular-nums ${waiting > 0 ? 'text-state-needs-you' : ''}`}>{waiting}</span>
                      )}
                    </span>
                    {label}
                  </button>
                );
              })}
            </nav>
          )}
          {!native && <MobileSettingsSheet open={settingsOpen} onClose={closeSettings} prompt={installPrompt} />}
          {/* PAN-6051 D-8: the floating tab over every /m screen. */}
          {!route.browserSignIn && <MobileBrowserFloat openTabId={route.tab === 'browser' ? (route.browserTabId ?? null) : null} onOpen={openBrowserTab} />}
        </>
      )}
      {/* PAN-5208 D-9: an overlay over the mounted app, never a gate. The phone app plays its own from ShellApp. */}
      {!native && <LogoSting ready={sessionAuthFailed || hasSnapshot} skip={initialDeepLink} />}
    </div>
    </MobileBrowserLinkProvider>
    </MobileSettingsLinkProvider>
    </PhoneCapabilitiesContext.Provider>
  );
}
