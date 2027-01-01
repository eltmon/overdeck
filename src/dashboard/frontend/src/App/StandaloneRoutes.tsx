import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EventRouter } from '../components/EventRouter';
import { NewBuildBanner } from '../components/NewBuildBanner';
import { StandaloneTerminal } from '../components/StandaloneTerminal';
import { DiffPanel } from '../components/DiffPanel';
import { DiffWorkerPoolProvider } from '../components/DiffWorkerPoolProvider';
import type { TurnDiffSummary } from '../components/chat/chat-types';
import { ConversationPanel } from '../components/chat/ConversationPanel';
import { FlywheelConversationPane } from '../components/flywheel/FlywheelConversationPane';
import type { ViewMode as ConversationViewMode } from '../components/chat/ConversationPanel';
import type { Conversation } from '../components/CommandDeck/ConversationList';
import { useCodexAutoRetry } from '../hooks/useCodexAutoRetry';

export function StandaloneTerminalRoute({ sessionName, token }: { sessionName: string; token?: string }) {
  useCodexAutoRetry();
  return (
    <main className="h-screen overflow-hidden bg-[#0d1117]">
      <h1 className="sr-only">Terminal</h1>
      <EventRouter />
      <StandaloneTerminal sessionName={sessionName} token={token} />
    </main>
  );
}

/**
 * Standalone conversation popout (/popout/conversation/<id>). Renders ONLY the
 * conversation — no sidebar, awareness rail, status pills, or other dashboard
 * chrome. This is the target for the in-pane "Detach" button, drag-to-detach
 * in the PaneBar, and the ⋮ → "Pop out to window" menu item; users want to
 * focus on one conversation, not duplicate the whole app.
 *
 * Fetches the conversation by numeric id via /api/conversations/<id> (the same
 * endpoint the host app uses), then mounts <ConversationPanel> directly. The
 * EventRouter is included so live updates (new messages, status changes) keep
 * flowing in via the existing WebSocket transport — standalone != disconnected.
 *
 * Optional query params:
 *   view=terminal   start in terminal mode (matches the /conv/<id>?view=... deep-link).
 *
 * PAN-6195: viewMode is local state (not just derived from the query param), so
 * the permission card's Open terminal (via onViewModeChange) can switch this
 * popout to its terminal, the same as the Stage's own Conversation | Terminal toggle.
 */
export function StandaloneConversationPopoutRoute({ conversationId }: { conversationId: string }) {
  useCodexAutoRetry();
  const numericId = Number(conversationId);
  const [viewMode, setViewMode] = useState<ConversationViewMode>(
    () => (new URLSearchParams(window.location.search).get('view') === 'terminal' ? 'terminal' : 'conversation'),
  );
  const { data: conversation, isError, isLoading } = useQuery({
    queryKey: ['popout-conversation', numericId],
    queryFn: async () => {
      const res = await fetch(`/api/conversations/${numericId}`);
      if (!res.ok) throw new Error(`Failed to load conversation: ${res.status}`);
      return (await res.json()) as Conversation;
    },
    enabled: Number.isFinite(numericId) && numericId > 0,
    // Same cadence as the inline panel — keeps status (sessionAlive, etc.) fresh
    // without hammering the server. The EventRouter handles the streaming path.
    refetchInterval: 5000,
  });

  return (
    <main className="flex h-screen flex-col overflow-hidden bg-background">
      <h1 className="sr-only">{conversation?.title ?? conversation?.name ?? 'Conversation'}</h1>
      <EventRouter />
      <NewBuildBanner />
      <div className="min-h-0 flex-1">
      {!Number.isFinite(numericId) || numericId <= 0 ? (
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          Invalid conversation id.
        </div>
      ) : isLoading && conversation === undefined ? (
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          Loading conversation…
        </div>
      ) : isError || conversation === undefined ? (
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          Couldn’t load this conversation. It may have been archived or deleted.
        </div>
      ) : (
        <ConversationPanel
          conversation={conversation}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onArchived={() => window.close()}
        />
      )}
      </div>
    </main>
  );
}

/** The summaries fetch's HTTP failure, with the server's own `error` text (PAN-6704). */
class DiffSourceHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DiffSourceHttpError';
  }
}

/** A 4xx cannot heal by waiting; 5xx and network errors can (dashboard restart). */
function isDiffSourceClientError(error: unknown): error is DiffSourceHttpError {
  return error instanceof DiffSourceHttpError && error.status >= 400 && error.status < 500;
}

/**
 * Standalone diff popout (/popout/diff). Renders ONLY the diff — not the host
 * conversation/agent page. The pop-out button in DiffPanel passes `prefix` (the
 * diff fetch base, e.g. /api/conversations/<name>/diffs) plus the selected
 * turn/file via query params; this route refetches the turn summaries from that
 * base and mounts a bare full-width DiffPanel. Theme is applied at module load
 * from localStorage, and diffs are REST-driven, so no EventRouter is needed.
 * Compare mode (`diffTurnId=compare`) renders at once and does not need
 * `prefix`; the turn list is optional context there (PAN-6704).
 */
export function StandaloneDiffPopoutRoute() {
  useCodexAutoRetry();
  const search = new URLSearchParams(window.location.search);
  const prefix = search.get('prefix') ?? '';
  const agentId = search.get('agentId') ?? prefix;
  const repo = search.get('repo') ?? undefined;
  const root = search.get('root');
  const isCompare = search.get('diffTurnId') === 'compare';
  const { data, isError, error } = useQuery({
    queryKey: ['popout-diff-summaries', prefix],
    queryFn: async () => {
      const res = await fetch(prefix);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const message = typeof body?.error === 'string' && body.error.length > 0 ? body.error : 'Request failed';
        throw new DiffSourceHttpError(res.status, message);
      }
      return (await res.json()) as { summaries: TurnDiffSummary[] };
    },
    enabled: prefix.length > 0,
    // Same cadence as the inline panel (ConversationPanel) — keeps summaries
    // fresh as turns complete AND self-heals after a transient backend outage
    // (e.g. a watchdog dashboard restart) instead of dead-ending on the error
    // state after the default 3 retries. A 4xx can't heal by waiting, so it
    // stops the poll instead of retrying forever (PAN-6704).
    refetchInterval: (query) => (isDiffSourceClientError(query.state.error) ? false : 5000),
  });
  if (isCompare) {
    const notice =
      prefix.length === 0
        ? 'Turn list unavailable: no conversation diff source.'
        : isDiffSourceClientError(error)
          ? `Turn list unavailable: ${error.message} (HTTP ${error.status})`
          : isError && data === undefined
            ? 'Turn list unavailable — retrying…'
            : null;
    return (
      <main className="h-screen overflow-hidden bg-background">
        <h1 className="sr-only">Changes</h1>
        <div className="flex h-full flex-col">
          {notice && (
            <div role="status" className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
              {notice}
            </div>
          )}
          <div className="min-h-0 flex-1">
            <DiffWorkerPoolProvider>
              <DiffPanel
                mode="sheet"
                agentId={agentId}
                turnDiffSummaries={data?.summaries ?? []}
                diffUrlPrefix={prefix || undefined}
                repoPath={repo}
                explorerRootId={root}
              />
            </DiffWorkerPoolProvider>
          </div>
        </div>
      </main>
    );
  }
  return (
    <main className="h-screen overflow-hidden bg-background">
      <h1 className="sr-only">Changes</h1>
      {prefix.length === 0 || (isError && data === undefined) ? (
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {prefix.length === 0
            ? 'Missing diff source.'
            : isDiffSourceClientError(error)
              ? `Couldn't load this diff: ${error.message} (HTTP ${error.status})`
              : 'Failed to load this diff — retrying…'}
        </div>
      ) : data === undefined ? (
        // The summaries endpoint shells out to git per turn and can take seconds
        // on a long conversation — without this gate, DiffPanel mounts with an
        // empty summary list before the summaries load (PAN-4501).
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          Loading diff…
        </div>
      ) : (
        <DiffWorkerPoolProvider>
          <DiffPanel
            mode="sheet"
            agentId={agentId}
            turnDiffSummaries={data.summaries}
            diffUrlPrefix={prefix}
            repoPath={repo}
            explorerRootId={root}
          />
        </DiffWorkerPoolProvider>
      )}
    </main>
  );
}

/**
 * Standalone flywheel popout (/popout/flywheel-conversation, PAN-3964 FR-13):
 * the flywheel conversation pane and its run controls, without dashboard
 * chrome. The pane hides its own Pop out button on this path.
 */
export function StandaloneFlywheelPopoutRoute() {
  useCodexAutoRetry();
  return (
    <main className="h-screen overflow-hidden bg-background">
      <h1 className="sr-only">Flywheel</h1>
      <EventRouter />
      <FlywheelConversationPane />
    </main>
  );
}
