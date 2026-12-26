/**
 * PAN-7396: the network part of the dashboard's start.
 *
 * The data mode is found once, then watched. `ready` settles when it is known;
 * main.ts awaits it before anything polls, but after the socket is bound,
 * because the check may take seconds. A start in low-data mode begins the
 * start hold (`lib/network/start-hold.ts`). A peer dashboard starts no agents, so it holds nothing.
 */
import { startDataModeWatch } from '../../../lib/network/data-mode.js';
import { readDataModeSetting } from '../../../lib/network/data-mode-setting.js';
import { beginStartHold, onStartHoldReleased } from '../../../lib/network/start-hold.js';
import { releaseDeaconStartHold } from './deacon-supervisor.js';

export interface NetworkBoot {
  readonly ready: Promise<void>;
  readonly stop: () => void;
}

export function startNetworkBoot(
  options: { readonly isPeerDashboard: boolean },
  deps: { readonly watch: () => ReturnType<typeof startDataModeWatch>; readonly releaseDeacon: () => boolean } = {
    watch: () => startDataModeWatch(readDataModeSetting),
    releaseDeacon: releaseDeaconStartHold,
  },
): NetworkBoot {
  const watch = deps.watch();
  const unsubscribe = onStartHoldReleased(() => void deps.releaseDeacon());
  return {
    ready: watch.ready.then(({ low, reason }) => {
      if (!low) return;
      console.log(`[network] low-data mode (${reason ?? 'unknown reason'}): background requests are off${options.isPeerDashboard ? '' : ', and agents are not resumed until the operator says so'}`);
      if (!options.isPeerDashboard) beginStartHold(reason ?? 'low-data mode');
    }),
    stop: () => {
      watch.stop();
      unsubscribe();
    },
  };
}
