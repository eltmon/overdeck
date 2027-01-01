/** The phone app's root: identity, the account, URL opens, and which shell screen shows (PAN-4837). */
import { App } from '@capacitor/app';
import { PHONE_PAIR_LINK_PREFIX, parsePhonePairLink, type PhoneNotificationCategory } from '@overdeck/contracts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import { type DeviceIdentity, loadIdentity } from '../native/keys';
import { type LiveActivityStatus, OverdeckLiveActivity } from '../native/liveActivity';
import { type PushController, pushSupported, startPush, unregisterPush, usePushState } from '../native/push';
import { openAccountPage } from './accountPage';
import { defaultAppearanceDeps, installAppearance, useAppearance, writeAppearance } from './appearance';
import { type Connection, type ConnectionError, createConnection } from './connection';
import { createDirectory, type ShellDirectory } from './directory';
import { resetTransport } from '../../../../src/dashboard/frontend/src/lib/wsTransport';
import { deriveConnectionPhase, useConnectionPhase, useConnectionState } from '../../../../src/dashboard/frontend/src/lib/connectionState';
import { PHONE_HOME_PATH } from '../../../../src/dashboard/frontend/src/components/mobile/mobileNavigation';
import { PhoneAppearance } from '../../../../src/dashboard/frontend/src/components/mobile/PhoneAppearance';
import { groupPipelineIssues, PIPELINE_BOARD_PHASES } from '../../../../src/dashboard/frontend/src/lib/pipeline-state';
import { selectIssues, useDashboardStore } from '../../../../src/dashboard/frontend/src/lib/store';
import type { Issue } from '../../../../src/dashboard/frontend/src/types';
import { useVisualViewportVars } from '../../../../src/dashboard/frontend/src/lib/visualViewport';
import { installResumeHandler, lastResumedAt } from './lifecycle';
import { installLinkRecovery } from './linkRecovery';
import { installLinkTelemetry } from './linkTelemetry';
import { installLoadTelemetry } from './loadTelemetry';
import { createLiveActivityController, type LiveActivityController, liveActivityEnabled, setLiveActivityEnabled } from './liveActivity';
import { MachinesScreen } from './MachinesScreen';
import { MachineView } from './MachineView';
import { PhoneLaunch } from './PhoneLaunch';
import { NOTIFICATION_LINK_PREFIX, type NotificationOpen, parseNotificationLink } from './notificationLink';
import { markSynced, pauseFor, readNotificationPrefs, useNotificationPrefs, writeNotificationPrefs, type PauseChoice } from './notificationPrefs';
import { installNotificationPrefsMirror } from './notificationPrefsMirror';
import { createPrefsSync, type PrefsSync, putPrefsOver } from './notificationPrefsSync';
import { installNotificationTap } from './notificationTap';
import { PairScreen } from './PairScreen';
import { pairMachine } from './pairing';
import { keepBotDraftsOf } from '../../../../src/dashboard/frontend/src/components/bots/surfaces-drafts';
import { followMachine, forgetMatchedTheme, keepMatchedThemes, machineKey, readMatchedTheme, reloadPhoneTheme, usePhoneTheme } from './phoneTheme';
import { shellPlatform } from './platform';
import { createRelayMeter } from './relayMeter';
import { RemovedScreen } from './RemovedScreen';
import { lastDialError, onSessionChange, sessionLinked, setSession } from './session';
import { SettingsScreen } from './SettingsScreen';
import { SignInScreen } from './SignInScreen';
import { completeSignIn, isSignInCallback, startSignIn } from './signIn';
import { deleteAccountDevice, removeSelfOver, resetAllKeys, signOut, type SignOutDeps } from './signOut';
import { currentMachineId, readAccount, readMachines, setCurrentMachineId, useShellStore, writeMachines } from './store';
import type { PairedMachine } from './types';

type Boot = { kind: 'loading' } | { kind: 'failed'; message: string } | { kind: 'ready'; identity: DeviceIdentity };
/** Shell screens shown while signed in and no machine view is open. */
type View = { kind: 'machines' } | { kind: 'pair'; link: string | null } | { kind: 'settings' };

interface Services {
  directory: ShellDirectory;
  connection: Connection;
  liveActivity: LiveActivityController;
  /** Push registration on iOS (PAN-4838) and Android (PAN-4840). */
  push: PushController | null;
  /** Notification-prefs sync to every paired machine (PAN-5019 WI-8), wherever push is supported. */
  prefsSync: PrefsSync | null;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The URLs already handled in this WebView, newest last. Switching machines reloads the page (C-7),
 * and on Android `App.getLaunchUrl()` keeps answering the activity's original launch intent, and on
 * iOS it answers with the last URL that opened the app, even one delivered by `appUrlOpen` while it
 * ran. Without this a pair link would reopen the pair screen with a used code after each reload, and
 * an Android cold-launch notification link would replay over a later warm tap's screen (PAN-4840):
 * one slot cannot hold both the cold launch URL and a warm one, so handled URLs are kept: the first,
 * which on Android is the cold launch URL, plus the newest 19. Session storage survives a reload and is
 * empty in a new app process.
 */
const LAUNCH_URL_KEY = 'overdeck.launchUrlHandled';
const HANDLED_URLS_MAX = 20;

function readHandledUrls(): string[] {
  const raw = sessionStorage.getItem(LAUNCH_URL_KEY);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((u): u is string => typeof u === 'string');
  } catch {
    // A value written by an older build: one URL.
  }
  return [raw];
}

/** True the first time `url` is seen in this app process; records it either way. */
function takeLaunchUrl(url: string): boolean {
  try {
    const handled = readHandledUrls();
    if (handled.includes(url)) return false;
    // Keep the first entry: on Android it is the cold-launch URL getLaunchUrl() keeps answering.
    const next = [...handled, url];
    if (next.length > HANDLED_URLS_MAX) next.splice(1, next.length - HANDLED_URLS_MAX);
    sessionStorage.setItem(LAUNCH_URL_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: handle the URL.
  }
  return true;
}

const STARTED_KEY = 'overdeck.started';

/** True once in an app process: session storage is empty in a new one and survives a page load. */
function takeColdStart(): boolean {
  try {
    if (sessionStorage.getItem(STARTED_KEY) !== null) return false;
    sessionStorage.setItem(STARTED_KEY, '1');
    return true;
  } catch {
    // Storage unavailable: every page load looks alike, so the machine list stays reachable.
    return false;
  }
}

/** PAN-6156 WI-9: the dashboard store's issue counts, for `loadTelemetry`'s buckets (never sent raw). */
function phoneLoadCounts(): { issues: number; active: number } {
  const state = useDashboardStore.getState();
  const issues = selectIssues(state) as Issue[];
  const groups = groupPipelineIssues(issues, state.derivedIssueStateByIssueId);
  const active = PIPELINE_BOARD_PHASES.reduce((sum, phase) => sum + groups[phase].length, 0);
  return { issues: issues.length, active };
}

interface ShellAppProps {
  /** Default `location.assign`: opening a machine reloads the page (C-7). */
  navigate?: (path: string) => void;
}

export default function ShellApp({ navigate = (path) => location.assign(path) }: ShellAppProps) {
  useVisualViewportVars();
  // Runs in every boot state, including the sign-in screen (PAN-5041), and before the first paint (PAN-7975).
  useLayoutEffect(() => installAppearance(defaultAppearanceDeps()), []);
  const appearance = useAppearance();

  const [boot, setBoot] = useState<Boot>({ kind: 'loading' });
  /** Counts the starts; Retry on the launch screen adds one (PAN-7943). */
  const [bootAttempt, setBootAttempt] = useState(0);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'machines' });
  const [services, setServices] = useState<Services | null>(null);
  /** A pair link that arrived before sign-in; it opens the pair screen once signed in. */
  const [pendingPairLink, setPendingPairLink] = useState<string | null>(null);
  /** An Android notification tap (PAN-4840 FR-6); it opens its machine once signed in. */
  const [pendingOpen, setPendingOpen] = useState<NotificationOpen | null>(null);
  /** The page reloads for that machine. Until then a launch shows no other screen. */
  const [leaving, setLeaving] = useState(false);
  const account = useShellStore((s) => s.account);
  const paired = useShellStore((s) => s.machines);
  const setAccount = useShellStore((s) => s.setAccount);
  const setMachines = useShellStore((s) => s.setMachines);
  /** iOS only (PAN-4839): read once for the Settings row. */
  const [liveActivityStatus, setLiveActivityStatus] = useState<LiveActivityStatus | null>(null);
  const [liveActivityOn, setLiveActivityOn] = useState(liveActivityEnabled);

  const handleUrl = useCallback(
    async (url: string) => {
      // Callers pass a notification link only the first time this app process sees it. An
      // unparseable link matches no paired machine and shows the machine list.
      if (url.startsWith(NOTIFICATION_LINK_PREFIX)) {
        setPendingOpen(parseNotificationLink(url) ?? { environmentId: '', path: '' });
        return;
      }
      if (url.startsWith(PHONE_PAIR_LINK_PREFIX)) {
        setPendingPairLink(url);
        return;
      }
      if (!isSignInCallback(url)) return;
      try {
        setAccount(await completeSignIn(url));
        setSignInError(null);
      } catch (e) {
        setSignInError(errorText(e));
      }
    },
    [setAccount],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const identity = await loadIdentity();
        // The URL is read before the first screen, so a link opens its target and no other screen first (PAN-7943).
        const [storedAccount, machines, launch] = await Promise.all([readAccount(), readMachines(), App.getLaunchUrl()]);
        if (cancelled) return;
        setAccount(storedAccount);
        setMachines(machines);
        // PAN-7945: a cold start opens Home of the machine that was open last. The machine list stays the
        // start when somebody left the machine for it, and a link opens its own target.
        const coldStart = takeColdStart();
        if (coldStart && !launch?.url && storedAccount && location.pathname === '/' && machines.some((m) => m.environmentId === currentMachineId())) {
          history.replaceState(null, '', PHONE_HOME_PATH);
        }
        setBoot({ kind: 'ready', identity });
        if (launch?.url && takeLaunchUrl(launch.url)) await handleUrl(launch.url);
      } catch (e) {
        if (!cancelled) setBoot({ kind: 'failed', message: errorText(e) });
      }
    })();
    // Record a URL that arrives while running as handled too: iOS answers getLaunchUrl() with it
    // after the next reload, which would reopen the pair screen with a used code.
    const listener = App.addListener('appUrlOpen', ({ url }) => {
      // Each notification link is unique by its timestamp, so a repeat is a replay: skip it.
      if (!takeLaunchUrl(url) && url.startsWith(NOTIFICATION_LINK_PREFIX)) return;
      void handleUrl(url);
    });
    return () => {
      cancelled = true;
      void listener.then((handle) => handle.remove());
    };
  }, [handleUrl, setAccount, setMachines, bootAttempt]);

  useEffect(() => {
    if (account === null || pendingPairLink === null) return;
    // Also leaves the machine view, which would otherwise keep rendering over the pair screen.
    setCurrentMachineId(null);
    if (location.pathname !== '/') history.replaceState(null, '', '/');
    setView({ kind: 'pair', link: pendingPairLink });
    setPendingPairLink(null);
  }, [account, pendingPairLink]);

  useEffect(() => {
    if (account === null || pendingOpen === null) return;
    setPendingOpen(null);
    if (paired.some((m) => m.environmentId === pendingOpen.environmentId)) {
      setCurrentMachineId(pendingOpen.environmentId);
      setLeaving(true);
      navigate(pendingOpen.path);
    } else {
      setCurrentMachineId(null);
      if (location.pathname !== '/') history.replaceState(null, '', '/');
      setView({ kind: 'machines' });
    }
  }, [account, pendingOpen, paired, navigate]);

  // After boot, so the plugin's retained cold-launch tap finds the paired machines in the store (FR-8).
  const booted = boot.kind === 'ready';
  // The default `navigate` is a new function each render; the listener reads the latest one.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  useEffect(() => {
    // iOS only: Android notifications are posted by OverdeckMessagingService and arrive as an open link.
    if (!booted || !pushSupported() || shellPlatform() !== 'ios') return;
    return installNotificationTap({
      paired: () => useShellStore.getState().machines,
      signedIn: () => useShellStore.getState().account !== null,
      open: (target) => {
        if (target.kind === 'machine') {
          setCurrentMachineId(target.environmentId);
          navigateRef.current(target.path);
        } else {
          setCurrentMachineId(null);
          navigateRef.current('/');
        }
      },
    });
  }, [booted]);

  useEffect(() => {
    // iOS only (PAN-6649 D-7): mirrors the prefs into the shared Keychain group the
    // NotificationService extension reads, so an older machine's push can be dropped locally too.
    if (!booted || shellPlatform() !== 'ios') return;
    return installNotificationPrefsMirror();
  }, [booted]);

  const identity = boot.kind === 'ready' ? boot.identity : null;
  useEffect(() => {
    if (!identity || !account) return;
    const directory = createDirectory({
      identity,
      accountToken: async () => (await readAccount())?.token ?? null,
      label: account.label,
      platform: shellPlatform(),
    });
    const meter = createRelayMeter((bytes) => directory.client.send({ type: 'relay-usage', bytes }));
    const linkTelemetry = installLinkTelemetry({
      currentEnvironmentId: currentMachineId,
      onSessionChange,
      lastDialError,
      subscribePhase: (listener) => useConnectionState.subscribe((s) => listener(deriveConnectionPhase(s))),
      currentPhase: () => deriveConnectionPhase(useConnectionState.getState()),
      lastResumedAt,
    });
    const connection = createConnection({
      directory,
      meter,
      onLinkOpened: (id, route) => linkTelemetry.routeOpened(id, route),
      onChannelOpen: (id, outcome) => linkTelemetry.channelOpened(id, outcome),
    });
    const uninstallLoadTelemetry = installLoadTelemetry({
      currentEnvironmentId: currentMachineId,
      subscribeConnection: (listener) =>
        useConnectionState.subscribe((s) =>
          listener({ hasSnapshot: s.hasSnapshot, liveSnapshot: s.liveSnapshot, cachedIssuesStripped: s.cachedIssuesStripped }),
        ),
      counts: phoneLoadCounts,
      firstLinkOpenedAt: linkTelemetry.firstLinkOpenedAt,
      route: linkTelemetry.currentRoute,
    });
    const platform = shellPlatform();
    const push = pushSupported() ? startPush({ directory: directory.client, platform }) : null;
    const prefsSync = pushSupported()
      ? createPrefsSync({
        directory: directory.client,
        clientId: identity.clientId,
        paired: () => useShellStore.getState().machines,
        send: putPrefsOver(connection),
      })
      : null;
    const liveActivity = createLiveActivityController({ plugin: OverdeckLiveActivity, directory: directory.client, platform });
    setServices({ directory, connection, push, liveActivity, prefsSync });
    void directory.client.start();
    void liveActivity.refresh();
    // The operator may change the iOS permission in iOS Settings while the app is in the background,
    // so the Settings row reads it again on every resume.
    const readLiveActivityStatus = () => {
      if (platform !== 'ios') return;
      OverdeckLiveActivity.status().then(setLiveActivityStatus, (e: unknown) => console.warn('[live-activity] status failed', e));
    };
    readLiveActivityStatus();
    const uninstallResume = installResumeHandler(() => ({
      directory: directory.client,
      connection,
      resetTransport: () => resetTransport(),
      liveActivity: {
        refresh: () => {
          readLiveActivityStatus();
          return liveActivity.refresh();
        },
      },
    }));
    const uninstallLinkRecovery = installLinkRecovery({
      dialer: directory.dialer,
      currentEnvironmentId: currentMachineId,
      phase: () => deriveConnectionPhase(useConnectionState.getState()),
      requestReconnect: () => useConnectionState.getState().requestReconnect(),
    });
    return () => {
      uninstallResume();
      uninstallLinkRecovery();
      linkTelemetry.uninstall();
      uninstallLoadTelemetry();
      push?.stop();
      prefsSync?.stop();
      liveActivity.dispose();
      meter.stop();
      directory.client.stop();
      directory.dialer.close();
      setServices(null);
    };
  }, [identity, account]);

  const labelFor = useCallback(
    (link: string) => {
      const environmentId = parsePhonePairLink(link)?.environmentId;
      return services?.directory.client.machines.find((m) => m.environmentId === environmentId)?.label ?? 'the machine';
    },
    [services],
  );

  const pair = useCallback(
    (link: string) => {
      if (!services || !identity || !account) return Promise.reject(new Error('Not signed in.'));
      return pairMachine(link, {
        machines: () => services.directory.client.machines,
        connection: services.connection,
        identity,
        phoneLabel: account.label,
        notificationPreferences: readNotificationPrefs,
        onPreferencesStored: markSynced,
      });
    },
    [services, identity, account],
  );

  // The machine view: a current, paired machine at /m (C-7: switching machines reloads the page).
  const current = paired.find((m) => m.environmentId === currentMachineId()) ?? null;
  const inMachineView = current !== null && location.pathname.startsWith('/m');
  // PAN-6644 WI-8: the dial-error notice renders only while actually disconnected.
  const phase = useConnectionPhase();
  const dialError = useSyncExternalStore(onSessionChange, lastDialError);
  const connection = services?.connection ?? null;
  /** The machine the shims route to; MachineView mounts only after it is set, so its first request finds it. */
  const [sessionFor, setSessionFor] = useState<string | null>(null);
  useEffect(() => {
    if (!inMachineView || !current || !connection) return;
    setSession(current, connection);
    setSessionFor(current.environmentId);
    return () => {
      setSession(null, null);
      setSessionFor(null);
    };
  }, [inMachineView, current, connection]);

  // PAN-7975: Match computer reads the open machine's theme once for each live connection, which a return
  // to the app also makes anew, and never asks while it is off.
  const { matchComputer } = usePhoneTheme();
  const accountId = account?.deviceId ?? null;
  const themeMachine = accountId !== null && sessionFor !== null ? machineKey(accountId, sessionFor) : null;
  const live = phase === 'live';
  useEffect(() => {
    if (themeMachine === null) return;
    followMachine(themeMachine);
    if (matchComputer && live) return readMatchedTheme();
  }, [themeMachine, matchComputer, live]);
  useLayoutEffect(() => {
    if (booted) keepMatchedThemes(accountId === null ? [] : paired.map((m) => machineKey(accountId, m.environmentId)));
  }, [booted, accountId, paired]);
  useLayoutEffect(() => {
    if (booted) keepBotDraftsOf(accountId === null ? [] : paired.map((m) => m.environmentId));
  }, [booted, accountId, paired]);
  const removed = dialError?.kind === 'removed';
  useEffect(() => {
    if (removed && themeMachine !== null) forgetMatchedTheme(themeMachine);
  }, [removed, themeMachine]);

  const push = services?.push ?? null;
  const pushState = usePushState(push);

  const { revision, prefs } = useNotificationPrefs();
  const [unsyncedMachines, setUnsyncedMachines] = useState<ReadonlyArray<{ label: string; status: 'relayed' | 'pending' | 'outdated' | 'failed' }>>([]);
  useEffect(() => {
    const prefsSync = services?.prefsSync;
    if (!prefsSync) {
      setUnsyncedMachines([]);
      return;
    }
    const recompute = () => {
      setUnsyncedMachines(
        paired.flatMap((m) => {
          const status = prefsSync.status(m.environmentId);
          return status === 'synced' ? [] : [{ label: m.label, status }];
        }),
      );
    };
    recompute();
    return prefsSync.onChange(recompute);
    // `revision` is read indirectly through `prefsSync.status`; re-running on every prefs change
    // catches the case where syncNow() finds no online machine to send to and so never notifies.
  }, [services, paired, revision]);
  const onPause = useCallback((choice: PauseChoice) => writeNotificationPrefs({ ...prefs, pause: pauseFor(choice, new Date()) }), [prefs]);
  const onResume = useCallback(() => writeNotificationPrefs({ ...prefs, pause: null }), [prefs]);
  const onToggleCategory = useCallback(
    (category: PhoneNotificationCategory, on: boolean) =>
      writeNotificationPrefs({ ...prefs, muted: on ? prefs.muted.filter((c) => c !== category) : [...prefs.muted, category] }),
    [prefs],
  );

  const leaveMachine = useCallback((next: View) => {
    setCurrentMachineId(null);
    history.replaceState(null, '', '/');
    setView(next);
  }, []);

  const openSettings = useCallback(() => leaveMachine({ kind: 'settings' }), [leaveMachine]);

  const forget = useCallback(
    async (environmentId: string, next: View = { kind: 'machines' }) => {
      const remaining = paired.filter((m) => m.environmentId !== environmentId);
      await writeMachines(remaining);
      setMachines(remaining);
      leaveMachine(next);
    },
    [paired, setMachines, leaveMachine],
  );

  const cleanupDeps = useCallback(
    (): SignOutDeps => ({
      machines: paired,
      account,
      removeSelf: services ? removeSelfOver(services.connection) : () => Promise.reject(new Error('no connection')),
      directory: services?.directory.client ?? null,
      deleteDevice: (record) => deleteAccountDevice(record),
      unregisterPush: shellPlatform() === 'android' ? () => unregisterPush('android') : undefined,
      endLiveActivity: shellPlatform() === 'ios' ? () => OverdeckLiveActivity.end() : undefined,
      resetKeys: resetAllKeys,
      clearStorage: () => {
        localStorage.clear();
        reloadPhoneTheme();
      },
      reload: () => navigate('/'),
    }),
    [paired, account, services, navigate],
  );
  const runSignOut = useCallback(() => signOut(cleanupDeps()), [cleanupDeps]);

  const liveActivitySetting = liveActivityStatus && services
    ? {
      available: liveActivityStatus.supported,
      allowed: liveActivityStatus.enabled,
      enabled: liveActivityOn,
      onChange: (on: boolean) => {
        setLiveActivityEnabled(on);
        setLiveActivityOn(on);
        void (on ? services.liveActivity.refresh() : services.liveActivity.disable());
      },
    }
    : null;

  const openMachines = useCallback(() => {
    setCurrentMachineId(null);
    navigate('/');
  }, [navigate]);

  const onPaired = useCallback(
    (machine: PairedMachine) => {
      setCurrentMachineId(machine.environmentId);
      navigate(PHONE_HOME_PATH);
    },
    [navigate],
  );

  // PAN-7943: the launch screen ends when a screen can be used, and does not come back on this page.
  // A machine's screens can be used once it was reached, or at once with the data of the last visit.
  const linked = useSyncExternalStore(onSessionChange, sessionLinked);
  const hasSnapshot = useConnectionState((s) => s.hasSnapshot);
  const [crashed, setCrashed] = useState(false);
  const usable = boot.kind === 'ready' && !leaving
    && (account === null
      || (services !== null && pendingOpen === null && pendingPairLink === null
        && (!inMachineView || linked || hasSnapshot || crashed || dialError?.kind === 'removed')));
  const [launched, setLaunched] = useState(false);
  if (usable && !launched) setLaunched(true);
  const launching = !usable && !launched;

  const directoryClient = services?.directory.client ?? null;
  const directoryState = useSyncExternalStore(
    useCallback((onChange: () => void) => directoryClient?.onStateChange(onChange) ?? (() => {}), [directoryClient]),
    () => directoryClient?.state ?? null,
  );
  /** The failure the last retry answered; the next one is a new object. */
  const [retriedError, setRetriedError] = useState<ConnectionError | null>(null);
  const retryLaunch = () => {
    if (boot.kind === 'failed') {
      setBoot({ kind: 'loading' });
      setBootAttempt((n) => n + 1);
      return;
    }
    setRetriedError(dialError);
    // A refusal stops the directory's own retries.
    if (directoryClient && (directoryClient.state === 'off' || directoryClient.state === 'refused')) {
      directoryClient.stop();
      void directoryClient.start();
    }
    useConnectionState.getState().requestReconnect();
  };
  const launchStage = !inMachineView || !current
    ? 'Starting Overdeck…'
    : directoryState === 'online' ? `Connecting to ${current.label}…` : 'Connecting to overdeck.ai…';

  return (
    <PhoneAppearance name="mobile-shell">
      {boot.kind !== 'ready' ? null : account === null ? (
        <SignInScreen
          error={signInError}
          onSignIn={() => startSignIn(boot.identity, shellPlatform())}
        />
      ) : services === null ? null : inMachineView && current ? (
        dialError?.kind === 'removed' ? (
          <RemovedScreen
            label={current.label}
            onPairAgain={() => leaveMachine({ kind: 'pair', link: null })}
            onForget={() => void forget(current.environmentId)}
          />
        ) : sessionFor !== current.environmentId ? null : (
          // It starts its requests behind the launch screen, which nothing passes until it can be used.
          <div className="contents" inert={launching}>
            <MachineView
              label={current.label}
              onMachines={openMachines}
              onSettings={openSettings}
              onCrash={() => setCrashed(true)}
              notice={dialError && phase !== 'live' && !launching ? (
                <div role="alert" data-component="phone-connection-notice" className="border-b border-border bg-background px-4 py-2 text-sm text-foreground">
                  <p>{dialError.message}</p>
                  <p className="text-xs text-muted-foreground">Messages you sent may still arrive. They update when the connection is back.</p>
                </div>
              ) : null}
            />
          </div>
        )
      ) : view.kind === 'machines' ? (
        <MachinesScreen
          client={services.directory.client}
          paired={paired}
          onPair={() => setView({ kind: 'pair', link: null })}
          onSettings={() => setView({ kind: 'settings' })}
          onSignInAgain={runSignOut}
          navigate={navigate}
        />
      ) : view.kind === 'pair' ? (
        <PairScreen
          key={view.link ?? ''}
          initialLink={view.link}
          labelFor={labelFor}
          pair={pair}
          onPaired={onPaired}
          onCancel={() => setView({ kind: 'machines' })}
        />
      ) : (
        <SettingsScreen
          account={account}
          machines={paired}
          liveActivity={liveActivitySetting}
          onForget={(environmentId) => void forget(environmentId, { kind: 'settings' })}
          onSignOut={runSignOut}
          onBack={() => setView({ kind: 'machines' })}
          appearance={appearance}
          onAppearanceChange={writeAppearance}
          onDeleteAccount={() => void openAccountPage()}
          notifications={
            push && pushState
              ? {
                ...pushState,
                platform: shellPlatform(),
                onChange: (on) => (on ? void push.enable() : push.disable()),
                prefs,
                onPause,
                onResume,
                onToggleCategory,
                unsynced: unsyncedMachines,
              }
              : undefined
          }
        />
      )}
      {launching ? (
        <PhoneLaunch
          stage={launchStage}
          failure={boot.kind === 'failed' ? `Overdeck could not start: ${boot.message}` : (inMachineView && dialError?.message) || null}
          retrying={dialError !== null && dialError === retriedError}
          onRetry={retryLaunch}
          onMachines={inMachineView ? () => leaveMachine({ kind: 'machines' }) : null}
        />
      ) : null}
    </PhoneAppearance>
  );
}
