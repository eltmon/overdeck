/**
 * PAN-7396: the network part of the dashboard's start.
 *
 * The data mode is found once, then watched. `ready` settles when it is known;
 * main.ts awaits it before anything polls, but after the socket is bound,
 * because the check may take seconds. A start in low-data mode begins the
 * start hold (`lib/network/start-hold.ts`). A start without a network holds too,
 * until a link appears: a normal one releases the hold, a metered one keeps it for the operator.
 * A peer dashboard starts no agents, so it holds nothing.
 *
 * Automatic GitHub reads wait from here on until the first pulse was answered
 * (`lib/network/first-answer.ts`, PAN-7441). A peer dashboard sends no pulse.
 */
import { hasDefaultRoute, refreshDataMode, startDataModeWatch, type DataModeState } from '../../../lib/network/data-mode.js';
import { readDataModeSetting } from '../../../lib/network/data-mode-setting.js';
import { holdForFirstAnswer } from '../../../lib/network/first-answer.js';
import { beginStartHold, isStartHeld, onStartHoldReleased, releaseStartHold, setStartHoldReason } from '../../../lib/network/start-hold.js';
import { NO_NETWORK_REASON } from '@overdeck/contracts';
import { releaseDeaconStartHold } from './deacon-supervisor.js';

export const LINK_CHECK_MS = 10_000;

export interface NetworkBoot {
  readonly ready: Promise<void>;
  readonly stop: () => void;
}

interface NetworkBootDeps {
  readonly watch: () => ReturnType<typeof startDataModeWatch>;
  readonly releaseDeacon: () => boolean;
  readonly hasLink: () => Promise<boolean>;
  readonly readMode: () => Promise<DataModeState>;
}

export function startNetworkBoot(
  options: { readonly isPeerDashboard: boolean },
  overrides: Partial<NetworkBootDeps> = {},
): NetworkBoot {
  if (!options.isPeerDashboard) holdForFirstAnswer('api.github.com');
  const deps: NetworkBootDeps = {
    watch: () => startDataModeWatch(readDataModeSetting),
    releaseDeacon: releaseDeaconStartHold,
    hasLink: hasDefaultRoute,
    readMode: () => refreshDataMode(readDataModeSetting),
    ...overrides,
  };
  const watch = deps.watch();
  let linkTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** Decides once a link is there. The operator may have released the hold before that. */
  const awaitLink = (): void => {
    if (stopped) return;
    linkTimer = setTimeout(() => void (async () => {
      if (!isStartHeld()) return;
      if (!await deps.hasLink()) return awaitLink();
      const { low, reason } = await deps.readMode();
      if (stopped || !isStartHeld()) return;
      if (low) return setStartHoldReason(reason ?? 'low-data mode');
      console.log('[network] the network is back: what the start held now runs');
      releaseStartHold();
    })().catch(() => awaitLink()), LINK_CHECK_MS);
    linkTimer.unref?.();
  };
  const unsubscribe = onStartHoldReleased(() => void deps.releaseDeacon());
  return {
    ready: watch.ready.then(async ({ low, reason }) => {
      if (!low) {
        if (options.isPeerDashboard || await deps.hasLink()) return;
        console.log('[network] no network: agents are not resumed until there is one');
        beginStartHold(NO_NETWORK_REASON);
        awaitLink();
        return;
      }
      console.log(`[network] low-data mode (${reason ?? 'unknown reason'}): background requests are off${options.isPeerDashboard ? '' : ', and agents are not resumed until the operator says so'}`);
      if (!options.isPeerDashboard) beginStartHold(reason ?? 'low-data mode');
    }),
    stop: () => {
      stopped = true;
      clearTimeout(linkTimer);
      watch.stop();
      unsubscribe();
    },
  };
}
