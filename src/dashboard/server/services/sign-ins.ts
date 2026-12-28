/**
 * The dashboard's wiring of both kinds of sign-in: the stored requests, whether the asker still
 * exists, and the message that tells it the result. `makeSignInWatch` (PAN-7797) adds the browser
 * host's tabs; `ownSignIns` (PAN-7838) are the ones in the person's own browser, which need no host.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { Cause, Effect, Exit } from 'effect';

import type { ResolveOwnerProfile } from '../../../lib/browser/agent-profile.js';
import { BrowserTabNotFoundError, BrowserTabNotLiveError, type ServerBrowser } from '../../../lib/browser/server-browser.js';
import { type OwnSignIn, OwnSignIns } from '../../../lib/browser/sign-in/own.js';
import { SignInWatch, type WatchedSignIn } from '../../../lib/browser/sign-in/watch.js';
import { type AgentRequests, agentRequests, type AgentRequestView } from './agent-requests.js';

/** The request as the watch sees it, or null for another kind and for a sign-in without a tab. */
export function watchedSignIn(view: AgentRequestView): WatchedSignIn | null {
  if (view.kind !== 'sign-in' || !view.signIn) return null;
  return { id: view.id, agentId: view.agentId, agentKind: view.agentKind, issueId: view.issueId, site: view.name ?? '', facts: view.signIn };
}

/** A sign-in in the person's own browser, without its address; null for every other request. */
export function ownSignIn(view: AgentRequestView): OwnSignIn | null {
  if (view.kind !== 'sign-in' || view.signIn) return null;
  return { id: view.id, agentId: view.agentId, agentKind: view.agentKind, issueId: view.issueId, site: view.name ?? '' };
}

/** Whose tab a sign-in opens in when its own is gone: the first owner its agent reaches. */
function ownerOf({ agentKind, agentId, issueId }: WatchedSignIn): BrowserTabOwner {
  if (agentKind === 'conversation') return { kind: 'conversation', name: agentId };
  return issueId === null ? { kind: 'floating' } : { kind: 'issue', issueId };
}

/** Runs a host effect as a promise that rejects with the typed error itself. */
async function runHost<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

export function makeSignInWatch(service: ServerBrowser['Service'], agentProfile: ResolveOwnerProfile, requests: AgentRequests = agentRequests): SignInWatch {
  return new SignInWatch({
    store: {
      pending: () => requests.listPending().flatMap((view) => watchedSignIn(view) ?? []),
      settle: (id, outcome) => requests.settle(id, outcome),
      move: (id, tabId) => requests.moveSignIn(id, tabId),
    },
    tabs: {
      list: async () => (await Effect.runPromise(service.listTabs({ includeHidden: true }))).tabs,
      ifLive: async (tabId, work) => {
        const exit = await Effect.runPromiseExit(service.withTab(tabId, (tab) => Effect.promise(() => work(tab)), { lane: 'observe' }));
        if (Exit.isSuccess(exit)) return { live: true, value: exit.value };
        const error = Cause.squash(exit.cause);
        if (error instanceof BrowserTabNotLiveError || error instanceof BrowserTabNotFoundError) return { live: false };
        throw error;
      },
      protect: (tabId, reason) => Effect.runPromise(service.protect(tabId, reason)),
      openAgain: async (request) => {
        const owner = ownerOf(request);
        const { startOrigin } = request.facts;
        // `server`: the sign-in screen shows a streamed tab, also in the desktop app.
        const tab = await runHost(service.openTab({
          owner, profileId: await agentProfile(owner), render: 'server', opener: 'agent', ...(startOrigin === null ? {} : { url: startOrigin }),
        }));
        return tab.tabId;
      },
    },
    askerEnded,
    notify: tellAsker,
  });
}

export function makeOwnSignIns(requests: AgentRequests = agentRequests): OwnSignIns {
  return new OwnSignIns({
    pending: () => requests.listPending().flatMap((view) => ownSignIn(view) ?? []),
    settle: (id, outcome) => requests.settle(id, outcome),
    askerEnded,
    notify: tellAsker,
  });
}

/** The dashboard's one instance, like the store it reads. */
export const ownSignIns = makeOwnSignIns();

async function askerEnded(request: OwnSignIn): Promise<boolean> {
  const { liveAsker } = await import('./agent-questions.js');
  const facts = await liveAsker({ kind: request.agentKind, id: request.agentId });
  return facts === null || facts.ended;
}

/** Loaded late: both doors bring a large part of the server. */
async function tellAsker(request: OwnSignIn, text: string): Promise<void> {
  if (request.agentKind === 'agent') {
    const { messageAgent } = await import('../../../lib/agents/messaging.js');
    await messageAgent(request.agentId, text, 'sign-in', { dedupKey: request.id });
    return;
  }
  const { defaultDeliverToConversation } = await import('./pull-request-watch-notifier.js');
  if (!(await defaultDeliverToConversation(request.agentId, text))) {
    console.warn(`[sign-in] ${request.agentId} did not take the result of request ${request.id}`);
  }
}
