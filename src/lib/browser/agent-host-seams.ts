/**
 * The agent browser control seams in the browser host (PAN-6042 D-27): kept here so
 * server-browser.ts stays under its file-size ceiling, as design/host-seam.ts does for P4.
 *
 * - `installAgentTabHooks`: every page's console/network diagnostics, its per-tab address
 *   blocks (navigation policy layer 2) and the dashboard hand-off script (PAN-6219,
 *   `dashboard-handoff.ts`), called once from `createTabNow`.
 * - `agentPolicyArgs`: the navigation-policy PAC for each browser process (layer 1).
 * - `makeContextBlocks`: request-level blocks on every context (CP-6A fallback 1). Chromium never
 *   sends loopback addresses through a PAC, so layer 1 alone cannot keep pages off the dashboard;
 *   Playwright's context routing sees every frame's, worker's and service worker's requests, and
 *   WebSockets through `routeWebSocket`.
 * - `syncAgentClaim`: wraps `claimForAgent` so the tab snapshot's `agent` and the tab's private
 *   blocks follow the assignment, on claim and on release.
 * - `makeWithLiveTab` / `makeViewerCounts`: `ServerBrowser.withLiveTab` and `viewerCounts`.
 * - `makeAdjustTab`: `ServerBrowser.adjustTab`, P3's `adjust` chrome input (viewport setting,
 *   appearance) for an agent, so the setting is stored and every viewer follows (D-18).
 */
import { Effect } from 'effect';

import { AGENT_BROWSER_PROFILE_ID, type BrowserAppearance, type BrowserViewportSetting } from '@overdeck/contracts';
import type { BrowserContext, Page, Route } from 'playwright-core';

import { BrowserAgentError } from './agent-refs.js';
import { dispatchChromeInput } from './chrome-input.js';
import { installDashboardHandoff } from './dashboard-handoff.js';
import type { BrowserHostInternals, ChromeInput, ServerTab, ViewerHandle } from './host-types.js';
import {
  applyTabBlocks,
  blockReason,
  defaultNavigationPolicyInput,
  navigationPolicyArgs,
  normalizeHost,
  tabNeedsPrivateBlocks,
  type NavigationPolicyInput,
} from './navigation-policy.js';
import type { BrowserTabManager } from './tab-manager.js';
import { installTabDiagnostics } from './tab-diagnostics.js';

interface SeamDeps {
  /** Absent in hand-built test deps: the live policy then applies. */
  readonly navigationPolicy?: () => Promise<NavigationPolicyInput>;
  readonly warn: (message: string, error?: unknown) => void;
}

const policyOf = (deps: SeamDeps) => (deps.navigationPolicy ?? defaultNavigationPolicyInput)();

const blocksFailed = (deps: SeamDeps) => (error: unknown) => deps.warn('[browser] address blocks failed:', error);

/** Diagnostics, layer-2 address blocks and the dashboard hand-off for a new page. */
export async function installAgentTabHooks(tab: ServerTab, deps: SeamDeps): Promise<void> {
  installTabDiagnostics(tab);
  await policyOf(deps)
    .then(async (input) => {
      await applyTabBlocks(tab, input);
      // PAN-6219: a viewer's click on an allow-listed dashboard link becomes a hand-off prompt.
      await installDashboardHandoff(tab, input).catch((error: unknown) => deps.warn('[browser] dashboard hand-off failed:', error));
    })
    .catch(blocksFailed(deps));
}

/** Layer 1: the PAC arguments for one browser process; `privateNetwork` for the agents profile. */
export const agentPolicyArgs = (deps: SeamDeps) => async (options: { readonly privateNetwork: boolean }) =>
  navigationPolicyArgs(await policyOf(deps), options);

/** Records the tab's assigned agent and re-applies its address blocks. */
const syncAgent = (
  manager: BrowserTabManager['Service'],
  liveTab: (tabId: string) => ServerTab | undefined,
  deps: SeamDeps,
  tabId: string,
  agent: { readonly id: string; readonly label: string } | null,
) =>
  Effect.ignore(manager.setAgent({ tabId, agent })).pipe(
    Effect.andThen(
      Effect.promise(async () => {
        const tab = liveTab(tabId);
        if (tab) await policyOf(deps).then((input) => applyTabBlocks(tab, input)).catch(blocksFailed(deps));
      }),
    ),
  );

/** D-8, D-17: a claim publishes the assignment and switches the private blocks; its release undoes both. */
export const syncAgentClaim =
  (manager: BrowserTabManager['Service'], liveTab: (tabId: string) => ServerTab | undefined, deps: SeamDeps) =>
  <E>(tabId: string, claim: { readonly agentId: string; readonly label: string }, claimed: Effect.Effect<() => void, E>) =>
    claimed.pipe(
      Effect.tap(() => syncAgent(manager, liveTab, deps, tabId, { id: claim.agentId, label: claim.label })),
      Effect.map((release) => () => {
        release();
        void Effect.runPromise(syncAgent(manager, liveTab, deps, tabId, null));
      }),
    );

/** `ServerBrowser.withLiveTab`: runs `work` on the tab's live page, loading an Unloaded tab first. */
export const makeWithLiveTab =
  <E>(attempt: <A>(run: () => Promise<A>) => Effect.Effect<A, E>, loadTab: (tabId: string, force: boolean) => Promise<ServerTab>) =>
  <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) =>
    attempt(async () => {
      const tab = await loadTab(tabId, false);
      try {
        return { done: true as const, value: await work(tab) };
      } catch (error) {
        // An agent error is the work's own answer (its code and status); `attempt` would turn it
        // into a generic operation failure, so it leaves as a defect the route squashes back out.
        if (error instanceof BrowserAgentError) return { done: false as const, error };
        throw error;
      }
    }).pipe(Effect.flatMap((outcome) => (outcome.done ? Effect.succeed(outcome.value) : Effect.die(outcome.error))));

/** `ServerBrowser.viewerCounts`: the viewers attached to each live tab. */
export const makeViewerCounts = (tabs: ReadonlyMap<string, ServerTab>) =>
  Effect.sync(() => new Map([...tabs].map(([tabId, tab]) => [tabId, tab.viewers])) as ReadonlyMap<string, number>);


/** The viewer an agent's `adjust` goes through: it receives nothing; P3 tells the real viewers. */
const AGENT_ADJUSTER: ViewerHandle = { id: 'agent', canOperate: true, person: false, push: () => undefined, selectMenu: null, contextPoint: null };

export interface TabAdjustment {
  readonly viewport?: BrowserViewportSetting;
  readonly appearance?: BrowserAppearance;
}

/** `ServerBrowser.adjustTab`: P3's `adjust` chrome input on the live tab. */
export const makeAdjustTab =
  <E>(
    attempt: <A>(run: () => Promise<A>) => Effect.Effect<A, E>,
    loadTab: (tabId: string, force: boolean) => Promise<ServerTab>,
    internals: BrowserHostInternals,
  ) =>
  (tabId: string, adjustment: TabAdjustment) =>
    attempt(async () => {
      const tab = await loadTab(tabId, false);
      const message = { type: 'adjust', ...adjustment } as ChromeInput;
      await Effect.runPromise(dispatchChromeInput(tab, AGENT_ADJUSTER, message, internals));
    });

const ROUTED_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const POLICY_CACHE_MS = 5_000;

/** Why a URL is blocked under the policy (with or without the private rule), or null. */
function blockedUrl(url: string, input: NavigationPolicyInput, privateRules: boolean): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!ROUTED_SCHEMES.has(parsed.protocol)) return null;
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const port = parsed.port === '' ? (secure ? 443 : 80) : Number(parsed.port);
  return blockReason(normalizeHost(parsed.hostname), port, input, { privateRules });
}

/**
 * CP-6A fallback 1: aborts blocked requests (`blockedbyclient`) and closes blocked WebSockets on a
 * context. The private rule applies in the agents profile, and elsewhere to a frame request of a
 * tab an agent drives; a worker request outside the agents profile gets the hard blocks only.
 */
export const makeContextBlocks =
  (deps: SeamDeps, tabs: ReadonlyMap<string, ServerTab>) =>
  async (context: BrowserContext, profileId: string): Promise<void> => {
    let cached: { readonly at: number; readonly input: Promise<NavigationPolicyInput> } | null = null;
    const policy = () => {
      if (!cached || Date.now() - cached.at > POLICY_CACHE_MS) cached = { at: Date.now(), input: policyOf(deps) };
      return cached.input;
    };
    await policy();
    const agentsProfile = profileId === AGENT_BROWSER_PROFILE_ID;
    const tabFor = (page: Page) => [...tabs.values()].find((tab) => tab.page === page);
    await context.route('**/*', async (route: Route) => {
      const request = route.request();
      let privateRules = agentsProfile;
      if (!privateRules) {
        try {
          const tab = tabFor(request.frame().page());
          privateRules = tab !== undefined && tabNeedsPrivateBlocks(tab);
        } catch {
          // A worker request has no frame: the hard blocks still apply.
        }
      }
      const input = await policy().catch(() => null);
      // No policy input: fail closed for this request.
      if (input === null || blockedUrl(request.url(), input, privateRules) !== null) return route.abort('blockedbyclient');
      return route.fallback();
    });
    const wsInput = await policy();
    await context.routeWebSocket(
      (url) => blockedUrl(url.href, wsInput, agentsProfile) !== null,
      (ws) => ws.close({ code: 1008, reason: 'Overdeck blocks this address in its browser.' }),
    );
  };
