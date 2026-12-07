/**
 * `browser_emulate` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.6, D-4, D-7, ORCA-21):
 * per-tab offline, extra request headers, geolocation and media features.
 *
 * Every override goes to the tab's own CDP session (`tab.cdp`), never a context-wide setter
 * (D-4: `context.setOffline` and friends would change every tab of the profile, the operator's
 * included). Media goes through `applyAppearance`, its owner, so the operator's
 * `prefers-color-scheme` and the agent's features share one `setEmulatedMedia` call. Header names
 * pass the D-8 deny-list. Agents may not change the environment of a tab of another profile
 * (D-3). Setting claims the tab; a `reset` alone is teardown (D-17: no claim, works while a
 * person controls the tab). `endEnvironment` undoes everything when the claim ends or a person
 * takes control.
 */
import type {
  BrowserAgentEnvironment,
  BrowserAgentMedia,
  BrowserEmulateInput,
  BrowserEmulateResult,
  BrowserGeolocationPermission,
} from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { harCaptureOf } from './agent-har.js';
import { interceptRuleCount } from './agent-intercept.js';
import { agentMediaFor, storeAgentMedia } from './agent-media.js';
import { checkHeaderNames, denyForeignData, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { evaluateInChromeWorld } from './chrome-probe.js';
import type { ServerTab } from './host-types.js';
import { appearanceOf, applyAppearance } from './site-display.js';

/** Accuracy in metres when the agent gives none. */
const DEFAULT_GEOLOCATION_ACCURACY = 100;

export const GEOLOCATION_PERMISSION_MESSAGE =
  'The page still needs location permission: a person answers the prompt in the browser pane, or the operator allows it in Settings → Browser → Site settings.';

interface TabEnvironment {
  /** The agent that set it, or `operator`. */
  owner: string;
  offline: boolean;
  headers: Record<string, string>;
  geolocation: { readonly latitude: number; readonly longitude: number; readonly accuracy: number } | null;
}

const environments = new WeakMap<ServerTab, TabEnvironment>();

const ownerOf = (caller: BrowserCaller) => (caller.kind === 'agent' ? caller.agentId : 'operator');

const networkConditions = (offline: boolean) => ({ offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

/** D-18: what the agent changed or started on the tab. */
export function environmentOf(tab: ServerTab): BrowserAgentEnvironment {
  const environment = environments.get(tab);
  return {
    offline: environment?.offline ?? false,
    headers: Object.keys(environment?.headers ?? {}),
    geolocation: environment?.geolocation ?? null,
    credentials: null,
    media: agentMediaFor(tab),
    interceptRules: interceptRuleCount(tab),
    capture: harCaptureOf(tab),
    recording: null,
  };
}

const setMedia = async (tab: ServerTab, media: BrowserAgentMedia | null) => {
  storeAgentMedia(tab, media);
  await applyAppearance(tab, appearanceOf(tab));
};

const geolocationPermission = async (tab: ServerTab): Promise<BrowserGeolocationPermission> => {
  const state = await evaluateInChromeWorld(
    tab,
    "navigator.permissions.query({ name: 'geolocation' }).then((status) => status.state, () => 'unknown')",
    { awaitPromise: true },
  ).catch(() => 'unknown');
  return state === 'granted' || state === 'prompt' || state === 'denied' ? state : 'unknown';
};

/** Clears every override on the tab and forgets it. */
async function clearAll(tab: ServerTab): Promise<void> {
  environments.delete(tab);
  await tab.cdp.send('Network.emulateNetworkConditions', networkConditions(false));
  await tab.cdp.send('Network.setExtraHTTPHeaders', { headers: {} });
  await tab.cdp.send('Emulation.clearGeolocationOverride');
  await setMedia(tab, null);
}

async function apply(tab: ServerTab, caller: BrowserCaller, input: BrowserEmulateInput): Promise<BrowserEmulateResult> {
  if (input.reset === true) await clearAll(tab);
  const environment = environments.get(tab) ?? { owner: ownerOf(caller), offline: false, headers: {}, geolocation: null };
  environment.owner = ownerOf(caller);
  environments.set(tab, environment);
  if (input.offline !== undefined) {
    await tab.cdp.send('Network.emulateNetworkConditions', networkConditions(input.offline));
    environment.offline = input.offline;
  }
  if (input.headers !== undefined) {
    await tab.cdp.send('Network.setExtraHTTPHeaders', { headers: input.headers });
    environment.headers = { ...input.headers };
  }
  let permission: BrowserGeolocationPermission | undefined;
  if (input.geolocation !== undefined) {
    if (input.geolocation === null) {
      await tab.cdp.send('Emulation.clearGeolocationOverride');
      environment.geolocation = null;
    } else {
      const geolocation = { ...input.geolocation, accuracy: input.geolocation.accuracy ?? DEFAULT_GEOLOCATION_ACCURACY };
      await tab.cdp.send('Emulation.setGeolocationOverride', geolocation);
      environment.geolocation = geolocation;
      permission = await geolocationPermission(tab);
    }
  }
  if (input.media !== undefined) {
    const { colorScheme: _colorScheme, ...media } = input.media;
    await setMedia(tab, media);
  }
  return {
    environment: environmentOf(tab),
    ...(permission === undefined ? {} : { geolocationPermission: permission }),
    ...(permission !== undefined && permission !== 'granted' ? { message: GEOLOCATION_PERMISSION_MESSAGE } : {}),
  };
}

/** `browser_emulate`. */
export async function emulate(rt: Pick<ObserveRuntime, 'browser'>, caller: BrowserCaller, input: BrowserEmulateInput): Promise<BrowserEmulateResult> {
  // Checked before anything is sent, so a refused call changes nothing.
  if (input.media && 'colorScheme' in input.media && input.media.colorScheme !== undefined) {
    throw new BrowserAgentError('bad_request', 'Use browser_set_appearance for the color scheme.');
  }
  if (input.headers) checkHeaderNames(Object.keys(input.headers));
  if (input.credentials !== undefined) {
    throw new BrowserAgentError('bad_request', 'HTTP credentials are not available yet.');
  }
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  const resetOnly = input.reset === true && Object.keys(input).every((key) => key === 'reset' || key === 'tabId');
  if (!resetOnly) return rt.browser.runMutation(caller, target, (tab) => apply(tab, caller, input));
  return rt.browser.runTeardown(target, async (tab) => {
    const environment = environments.get(tab);
    if (caller.kind === 'agent' && environment && environment.owner !== caller.agentId) {
      throw new BrowserAgentError('browser_agent_mismatch', 'Another agent set the environment of this tab.');
    }
    await clearAll(tab);
    return { environment: environmentOf(tab) };
  });
}

/** D-17: the claim ended or a person took control; undo every override. */
export async function endEnvironment(tab: ServerTab): Promise<void> {
  if (!environments.has(tab) && agentMediaFor(tab) === null) return;
  await clearAll(tab);
}
