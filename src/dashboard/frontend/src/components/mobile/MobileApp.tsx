/**
 * MobileApp — the phone shell at `/m` (PAN-2355).
 *
 * D-3 Deep links: `mobileNavigation.ts` lists the addresses and the screen each one names.
 * D-4 A standalone branch, lazy-loaded from App.tsx, with no desktop chrome
 *     (no Sidebar, Stage, terminals or dialog host). The desktop bundle gains
 *     only the lazy import.
 * D-6 The service worker is registered only from here, once on mount, in a
 *     secure production context. A failure logs one warning and never blocks
 *     the shell. PAN-2354's notifications control registers the same script
 *     and scope, so the two registrations stay idempotent.
 */
import { type ReactNode, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Settings } from 'lucide-react';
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
import { PhoneAppearance } from './PhoneAppearance';
import { MobileIssueSheet } from './MobileIssueSheet';
import { MobilePairScreen } from './MobilePairScreen';
import { MobilePipeline } from './MobilePipeline';
import { MobileSettingsLinkProvider } from './MobileSettingsLink';
import { MobileUsage } from './MobileUsage';
import { MobileBrowserScreen } from './browser/MobileBrowserScreen';
import { MobileBrowserLinkProvider } from './browser/mobileLinkActions';
import { MobileBrowserFloat } from './browser/MobileBrowserFloat';
import { isBotChat, isFullScreen, mobileBrowserPath, mobilePath, mobileTimelapsePath, navigateMobilePath, parentPath, PHONE_HOME_PATH, type MobileRoute, type MobileTab } from './mobileNavigation';
import { useKeptBotDrafts } from '../bots/surfaces-drafts';
import { PhoneBotsTitle } from './phoneBots';
import { backInPhoneTab } from './phoneHistory';
import { PhoneHome } from './PhoneHome';
import { PhoneNavigation, PhoneSectionHeader, SCREEN_TITLES, usePhonePage } from './PhoneNavigation';
import { usePhonePlace } from './phonePlace';
import { PhoneProject, PhoneProjectName, PhoneProjects } from './PhoneProjects';
import { PhoneTools } from './PhoneTools';
import { MobileTimelapseEntryRow } from './timelapse/MobileTimelapseEntryRow';
import { MobileTimelapseProjects } from './timelapse/MobileTimelapseProjects';
import { installUrlParsePolyfill } from '../../lib/parseUrl';
import { machineKeyOf, machineLabelOf, type PhoneCapabilities, PhoneCapabilitiesContext } from './phoneCapabilities';

// PAN-6051: the /m PWA on iOS before 18 has no URL.parse, which shared frontend code calls.
installUrlParsePolyfill();

// PAN-6709 D16: the player loads only when a timelapse opens, never in the /m start-up bundle.
const MobileTimelapseScreen = lazy(() => import('./timelapse/MobileTimelapseScreen'));
// PAN-8200: the pages of the bots are many, and a phone without bots never needs them.
const PhoneManagedBotSurfaces = lazy(() => import('../bots/surfaces-phone'));
const SignInScreen = lazy(() => import('../signIn/SignInScreen'));

const openScreen = (tab: MobileTab, ids: Partial<MobileRoute> = {}) =>
  navigateMobilePath(mobilePath({ tab, subjectId: null, conversationId: null, issueId: null, ...ids }));
const openConversation = (id: string) => openScreen('conversations', { conversationId: id });
const openIssue = (id: string) => openScreen('pipeline', { issueId: id });
const openBrowserTab = (tabId: string) => navigateMobilePath(mobileBrowserPath(tabId));

/** The first screens of the tabs; their headers have no Back. */
const isFirstScreen = ({ tab, projectKey }: MobileRoute): boolean => tab === 'home' || tab === 'conversations' || tab === 'tools' || (tab === 'projects' && !projectKey);

function useServiceWorkerRegistration(): void {
  useEffect(() => {
    // The phone app (PAN-4837) is a native shell: no service worker.
    if (isNativeShell() || !window.isSecureContext || !('serviceWorker' in navigator) || import.meta.env.DEV) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err: unknown) => {
      console.warn('[mobile] service worker registration failed', err);
    });
  }, []);
}

/**
 * `headerSlot`: in the phone app (PAN-4837 D-9) the header renders it in place
 * of the Settings button (PAN-5208 D-7); the PWA ignores it.
 * `capabilities`: the phone app's machine label and native functions (PAN-6051 D-13); the PWA passes none.
 * `connectionNotice`: an in-flow banner rendered above the scroll area regardless
 * of `fullScreen` (PAN-6644 WI-7); the phone app's shell passes its dial-error notice.
 */
export default function MobileApp({ headerSlot, capabilities, connectionNotice }: { headerSlot?: ReactNode; capabilities?: PhoneCapabilities; connectionNotice?: ReactNode } = {}) {
  const native = isNativeShell();
  const machine = machineKeyOf(capabilities ?? null);
  const { route, entry } = usePhonePage(machine);
  useKeptBotDrafts(machine);
  const main = useRef<HTMLElement>(null);
  usePhonePlace(main, entry.key);
  const sessionAuthFailed = useConnectionState((s) => s.sessionAuthFailed);
  const hasSnapshot = useConnectionState((s) => s.hasSnapshot);
  // PAN-5208 D-10: a deep-link open (read once, from the first route) skips the logo sting.
  const [initialDeepLink] = useState(() => isFullScreen(route) || route.subjectId !== null || Boolean(route.entryId) || Boolean(route.botsQuery));
  useServiceWorkerRegistration();
  useVisualViewportVars();
  useNotificationPauseSync(); // PAN-6264 D-11
  // Once, from the first render: the install event fires only near page load.
  const installPrompt = useInstallPrompt();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  /** Every Back on a page: to where it was opened from, or up when a link opened it. */
  const goBack = () => backInPhoneTab(parentPath(route));
  const fullScreen = isFullScreen(route);

  // "To approve" is no page for a person whose machine shows them no messages: a link to it leads back.
  const { feed: toApprove, loaded: toApproveLoaded } = useToApprove();
  const noToApprove = route.tab === 'to-approve' && toApproveLoaded && !showsToApprove(toApprove) && toApprove.decided.length === 0;
  const left = useRef<string | null>(null);
  useEffect(() => {
    // Once for each page: a second step back would leave the page before it too.
    if (!noToApprove || left.current === entry.key) return;
    left.current = entry.key;
    backInPhoneTab(PHONE_HOME_PATH);
  }, [noToApprove, entry.key]);

  return (
    <PhoneCapabilitiesContext.Provider value={capabilities ?? null}>
    <MobileSettingsLinkProvider openSettingsSheet={native ? undefined : () => setSettingsOpen(true)}>
    <MobileBrowserLinkProvider>
    <PhoneAppearance name="mobile-app">
      <EventRouter />
      {sessionAuthFailed && !native ? (
        <MobilePairScreen />
      ) : (
        <>
          {/* PAN-5236: the web /m shell only — the phone app's bundle cannot be reloaded to update (D-8). */}
          {!native && <NewBuildBanner safeAreaTop />}
          {!fullScreen && !isFirstScreen(route) && (
            <PhoneSectionHeader key={entry.key} title={route.projectKey ? <PhoneProjectName projectKey={route.projectKey} /> : route.botsQuery ? <PhoneBotsTitle query={route.botsQuery} /> : SCREEN_TITLES[route.tab]} machine={machineLabelOf(capabilities ?? null)} onBack={goBack} />
          )}
          {!fullScreen && isFirstScreen(route) && (
            <MobileScreenHeader
              leading={route.tab === 'home' ? <OverdeckLockup className="h-6" /> : undefined}
              title={route.tab === 'home' ? undefined : SCREEN_TITLES[route.tab]}
              trailing={
                native ? (
                  // The phone app's machine button, sized up to the phone's tap target.
                  <div className="flex min-w-0 items-center gap-2 [&_button]:min-h-touch [&_button]:min-w-touch">{headerSlot}</div>
                ) : (
                  <button
                    type="button"
                    aria-label="Settings"
                    onClick={() => setSettingsOpen(true)}
                    className="-mr-2 flex min-h-touch min-w-touch items-center justify-center text-muted-foreground active:text-foreground"
                  >
                    <Settings className="h-5 w-5" aria-hidden />
                  </button>
                )
              }
            />
          )}
          {/* PAN-7408: the machine is offline or saves data. */}
          {!fullScreen && <NetworkLine />}
          {/* PAN-6644 review fix: on a full-screen route MobileScreenHeader does not
              render, so the notice is the first in-flow child and needs its own
              top safe-area padding; the non-full-screen header already pads it. */}
          {connectionNotice ? (
            <div className={fullScreen ? 'pt-[env(safe-area-inset-top)]' : undefined}>{connectionNotice}</div>
          ) : null}
          {/* D-14: the watermark sits behind the scroller; main stays the scroll container (MobileNeedsYou scrolls via closest('main')). */}
          <div className="relative min-h-0 flex-1">
            {!fullScreen && <LogoWatermark />}
            <main ref={main} className="relative h-full overflow-y-auto">
              {/* PAN-7942: inside the scroller, so that with large text it cannot push the tab bar off the screen. */}
              {!native && !fullScreen && route.tab !== 'bots' && <MobileHintsBanner prompt={installPrompt} />}
              {route.tab === 'home' ? (
                <PhoneHome />
              ) : route.tab === 'projects' ? (
                route.projectKey ? <PhoneProject key={route.projectKey} projectKey={route.projectKey} /> : <PhoneProjects />
              ) : route.tab === 'tools' ? (
                <PhoneTools openSettings={() => setSettingsOpen(true)} />
              ) : route.tab === 'needs-you' ? (
                <MobileNeedsYou subjectId={route.subjectId} />
              ) : noToApprove ? null : route.tab === 'to-approve' ? (
                <MobileToApprove entryId={route.entryId ?? null} />
              ) : route.tab === 'conversations' ? (
                <MobileConversations
                  conversationId={route.conversationId}
                  onOpen={openConversation}
                  onBack={goBack}
                />
              ) : route.tab === 'bots' ? (
                <Suspense fallback={<MobileEmptyState title="Loading the bots…" />}>
                  <PhoneManagedBotSurfaces />
                </Suspense>
              ) : route.tab === 'usage' ? (
                <MobileUsage />
              ) : route.tab === 'browser' && route.browserSignIn ? (
                <Suspense fallback={<MobileEmptyState title="Loading the sign-in…" />}>
                  <SignInScreen key={route.browserSignIn} groupId={route.browserSignIn} onClose={goBack} />
                </Suspense>
              ) : route.tab === 'browser' ? (
                <MobileBrowserScreen
                  tabId={route.browserTabId ?? null}
                  owner={route.browserOwner ?? null}
                  onOpen={openBrowserTab}
                  onBack={goBack}
                />
              ) : route.tab === 'timelapse' ? (
                route.timelapseTarget ? (
                  <Suspense fallback={<MobileEmptyState title="Loading timelapse…" />}>
                    <MobileTimelapseScreen
                      target={route.timelapseTarget}
                      issueId={route.timelapseIssueId ?? null}
                      onBack={goBack}
                    />
                  </Suspense>
                ) : (
                  <MobileTimelapseProjects
                    onOpen={(key) => navigateMobilePath(mobileTimelapsePath({ kind: 'project', projectKey: key }))}
                  />
                )
              ) : route.issueId ? (
                <MobileIssueSheet issueId={route.issueId} event={route.issueEvent ?? null} onBack={goBack} />
              ) : (
                <>
                  {/* PAN-6709 D4a: the timelapse's entry point, above the unchanged pipeline list. */}
                  <MobileTimelapseEntryRow onOpen={() => navigateMobilePath(mobileTimelapsePath(null))} />
                  <MobilePipeline onOpen={openIssue} />
                </>
              )}
            </main>
          </div>
          {!fullScreen && !isBotChat(route) && <PhoneNavigation current={entry.tab} />}
          {!native && <MobileSettingsSheet open={settingsOpen} onClose={closeSettings} prompt={installPrompt} />}
          {/* PAN-6051 D-8: the floating tab over every /m screen. */}
          {!route.browserSignIn && <MobileBrowserFloat openTabId={route.tab === 'browser' ? (route.browserTabId ?? null) : null} onOpen={openBrowserTab} />}
        </>
      )}
      {/* PAN-5208 D-9: an overlay over the mounted app, never a gate. The phone app has its own launch, PhoneLaunch (PAN-7943). */}
      {!native && <LogoSting ready={sessionAuthFailed || hasSnapshot} skip={initialDeepLink} />}
    </PhoneAppearance>
    </MobileBrowserLinkProvider>
    </MobileSettingsLinkProvider>
    </PhoneCapabilitiesContext.Provider>
  );
}
