/**
 * The agent browser control seams in the browser host (PAN-6042 D-27): kept here so
 * server-browser.ts stays under its file-size ceiling, as design/host-seam.ts does for P4.
 *
 * - `installAgentTabHooks`: every page's console/network diagnostics and its per-tab address
 *   blocks (navigation policy layer 2), called once from `createTabNow`.
 * - `agentPolicyArgs`: the navigation-policy PAC for each browser process (layer 1).
 * - `syncAgentClaim`: wraps `claimForAgent` so the tab snapshot's `agent` and the tab's private
 *   blocks follow the assignment, on claim and on release.
 * - `makeWithLiveTab` / `makeViewerCounts`: `ServerBrowser.withLiveTab` and `viewerCounts`.
 * - `makeAdjustTab`: `ServerBrowser.adjustTab`, P3's `adjust` chrome input (viewport setting,
 *   appearance) for an agent, so the setting is stored and every viewer follows (D-18).
 */
import { Effect } from 'effect';

import type { BrowserAppearance, BrowserViewportSetting } from '@overdeck/contracts';

import { dispatchChromeInput } from './chrome-input.js';
import type { BrowserHostInternals, ChromeInput, ServerTab, ViewerHandle } from './host-types.js';
import { applyTabBlocks, navigationPolicyArgs, type NavigationPolicyInput } from './navigation-policy.js';
import type { BrowserTabManager } from './tab-manager.js';
import { installTabDiagnostics } from './tab-diagnostics.js';

interface SeamDeps {
  readonly navigationPolicy: () => Promise<NavigationPolicyInput>;
  readonly warn: (message: string, error?: unknown) => void;
}

const blocksFailed = (deps: SeamDeps) => (error: unknown) => deps.warn('[browser] address blocks failed:', error);

/** Diagnostics and layer-2 address blocks for a new page. */
export async function installAgentTabHooks(tab: ServerTab, deps: SeamDeps): Promise<void> {
  installTabDiagnostics(tab);
  await deps.navigationPolicy().then((input) => applyTabBlocks(tab, input)).catch(blocksFailed(deps));
}

/** Layer 1: the PAC arguments for one browser process; `privateNetwork` for the agents profile. */
export const agentPolicyArgs = (deps: SeamDeps) => async (options: { readonly privateNetwork: boolean }) =>
  navigationPolicyArgs(await deps.navigationPolicy(), options);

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
        if (tab) await deps.navigationPolicy().then((input) => applyTabBlocks(tab, input)).catch(blocksFailed(deps));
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
    attempt(async () => work(await loadTab(tabId, false)));

/** `ServerBrowser.viewerCounts`: the viewers attached to each live tab. */
export const makeViewerCounts = (tabs: ReadonlyMap<string, ServerTab>) =>
  Effect.sync(() => new Map([...tabs].map(([tabId, tab]) => [tabId, tab.viewers])) as ReadonlyMap<string, number>);


/** The viewer an agent's `adjust` goes through: it receives nothing; P3 tells the real viewers. */
const AGENT_ADJUSTER: ViewerHandle = { id: 'agent', canOperate: true, push: () => undefined, selectMenu: null };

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
