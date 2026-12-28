/**
 * The dashboard's wiring of the sign-in watch (PAN-7797): the stored requests, the browser host's
 * tabs, whether the asker still exists, and the message that tells it the result.
 */
import { Cause, Effect, Exit } from 'effect';

import { BrowserTabNotFoundError, BrowserTabNotLiveError, type ServerBrowser } from '../../../lib/browser/server-browser.js';
import { SignInWatch, type WatchedSignIn } from '../../../lib/browser/sign-in/watch.js';
import { type AgentRequests, agentRequests, type AgentRequestView } from './agent-requests.js';

/** The request as the watch sees it, or null for another kind. */
export function watchedSignIn(view: AgentRequestView): WatchedSignIn | null {
  if (view.kind !== 'sign-in' || !view.signIn) return null;
  return { id: view.id, agentId: view.agentId, agentKind: view.agentKind, site: view.name ?? '', facts: view.signIn };
}

export function makeSignInWatch(service: ServerBrowser['Service'], requests: AgentRequests = agentRequests): SignInWatch {
  return new SignInWatch({
    store: {
      pending: () => requests.listPending().flatMap((view) => watchedSignIn(view) ?? []),
      settle: (id, outcome) => requests.settle(id, outcome),
    },
    tabs: {
      list: async () => (await Effect.runPromise(service.listTabs({ includeHidden: true }))).tabs,
      ifLive: async (tabId, work) => {
        const exit = await Effect.runPromiseExit(service.withTab(tabId, (tab) => Effect.promise(() => work(tab)), { lane: 'observe' }));
        if (Exit.isSuccess(exit)) return { live: true, value: exit.value };
        const error = Cause.squash(exit.cause);
        if (error instanceof BrowserTabNotLiveError) return { live: false, exists: true };
        if (error instanceof BrowserTabNotFoundError) return { live: false, exists: false };
        throw error;
      },
      protect: (tabId, reason) => Effect.runPromise(service.protect(tabId, reason)),
    },
    askerEnded: async (request) => {
      const { liveAsker } = await import('./agent-questions.js');
      const facts = await liveAsker({ kind: request.agentKind, id: request.agentId });
      return facts === null || facts.ended;
    },
    notify: tellAsker,
  });
}

/** Loaded late: both doors bring a large part of the server. */
async function tellAsker(request: WatchedSignIn, text: string): Promise<void> {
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
