/**
 * The Flywheel page at /flywheel (PAN-3964 FR-8), restored as a derived view.
 *
 * Nothing on this page reads a stored run record: the header and the Status
 * tab come from `GET /api/flywheel/status` (the same deriver `pan flywheel
 * status` prints), State and Stats from the loop's `.pan/flywheel/` files and
 * the tracker, and the right column is the `conv-flywheel` conversation
 * itself. A failed status fetch reads as "can't reach the server", never
 * idle. A Needs-you jump shows the message in this embedded column and marks
 * the paragraph that asks (PAN-7710), so the card stays and can say how it ended.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../lib/needsYouPush';
import { Activity } from 'lucide-react';

import { updateSelectedSubagent } from '../components/chat/SubagentRail';
import { FlywheelConversationPane } from '../components/flywheel/FlywheelConversationPane';
import { FlywheelGitHubPause } from '../components/flywheel/FlywheelGitHubPause';
import { FlywheelHeadlineStrip } from '../components/flywheel/FlywheelHeadlineStrip';
import type { NeedsYouJump } from '../components/flywheel/FlywheelNeedsYouCards';
import { FlywheelOrderBookCard } from '../components/flywheel/FlywheelOrderBookCard';
import { FlywheelReportPane, FlywheelStatePane } from '../components/flywheel/FlywheelStatePane';
import { FlywheelStatsPanel } from '../components/flywheel/FlywheelStatsPanel';
import { FlywheelStatusPane, FreshnessBadge, inFlightCountLabel } from '../components/flywheel/FlywheelStatusPane';
import { FlywheelMergeTrainRail } from '../components/flywheel/FlywheelMergeTrainRail';
import { RailCard, StatusBadge, ToggleSwitch } from '../components/flywheel/primitives';
import { RESIZE_HANDLE_FOCUS, resizeHandleProps } from '../components/shared/resizeHandle';
import { FLYWHEEL_CONVERSATION_NAME, formatDuration, useFlywheelStatus, useMergeTrainConfig, useMergeTrainConfigMutation } from '../lib/flywheelApi';
import { useAgentQuestionFeed } from '../lib/agentQuestions';
import { consumePendingReveal, subscribeRevealNeedsYou } from '../lib/flywheelReveal';
import { resolveNeedsYouAction, type NeedsYouCard } from '../lib/flywheelNeedsYou';
import { requestNeedsYouPassage } from '../lib/needsYouPassage';
import { fetchConversationPendingInput } from '../lib/useDecisions';
import { useAskUserQuestionUiStore } from '../lib/askUserQuestionUiStore';

type RailTab = 'status' | 'state' | 'report' | 'stats';
const RAIL_TABS = ['status', 'state', 'report', 'stats'] as const;

export const FLYWHEEL_SPLIT_STORAGE_KEY = 'overdeck.ui.flywheelSplitWidth';
const SPLIT_MIN_LEFT = 360;
/** The conversation's minimum, 420 px, plus the 6 px handle. */
const SPLIT_MIN_RIGHT = 426;
const SPLIT_DEFAULT_LEFT = 560;

const AUTO_PICKUP_TITLE = 'Off: the loop picks up only backlog items the operator released. On: every ready, planned backlog item is pickable.';
const REQUIRE_UAT_TITLE = 'On: a PR may not merge until UAT has passed. Off: eligible merges may be scheduled through the auto-merge cooldown.';
const MERGE_TRAIN_TITLE = 'On: normal-priority PRs batch and merge together once the batch CI is green; strikes, critical, blocks-main, P0, urgent and substrate bug fixes still merge on their own. Off: every ready PR merges on its own. Single-repo GitLab projects, projects spanning several repos that do not set auto_merge_polyrepo: true, and servers with OVERDECK_DISABLE_AUTO_MERGE=1 never merge on their own: you merge their PRs by hand or promote their batches. A batch in a project spanning several repos always waits for you to merge it. Batch size and wait are in Settings.';

function readStoredSplit(): number {
  try {
    const parsed = Number(window.localStorage.getItem(FLYWHEEL_SPLIT_STORAGE_KEY));
    return Number.isFinite(parsed) && parsed >= SPLIT_MIN_LEFT ? parsed : SPLIT_DEFAULT_LEFT;
  } catch {
    return SPLIT_DEFAULT_LEFT;
  }
}

function SplitHandle({ width, onResize, onPointerDown }: {
  width: number;
  /** Holds the width to the room the page has. */
  onResize: (next: number) => void;
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      {...resizeHandleProps({
        label: 'Resize flywheel panes', orientation: 'vertical', grow: 'ArrowRight', step: 16,
        value: width, min: SPLIT_MIN_LEFT, max: Math.max(SPLIT_MIN_LEFT, window.innerWidth - SPLIT_MIN_RIGHT),
        measure: (handle) => handle.previousElementSibling?.getBoundingClientRect().width ?? 0,
        onResize,
      })}
      className={`hidden w-1.5 shrink-0 cursor-col-resize bg-border/40 hover:bg-primary/40 @[840px]/flywheel:block ${RESIZE_HANDLE_FOCUS}`}
      onPointerDown={onPointerDown}
    />
  );
}

interface FlywheelPageProps {
  onOpenSettings?: () => void;
  onNavigateIssue?: (issueId: string) => void;
  onOpenProject?: (deckKey: string) => void;
}

export function FlywheelPage({ onOpenSettings, onNavigateIssue, onOpenProject }: FlywheelPageProps) {
  const statusQuery = useFlywheelStatus();
  const questions = useAgentQuestionFeed();
  const status = statusQuery.data;
  const unreachable = statusQuery.isError;
  const configQuery = useMergeTrainConfig();
  const configMutation = useMergeTrainConfigMutation();
  const config = configQuery.data;

  const [tab, setTab] = useState<RailTab>('status');
  const [leftWidth, setLeftWidth] = useState<number>(readStoredSplit);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const leftWidthRef = useRef(leftWidth);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const polling = useNeedsYouPolling();
  const pendingInputQuery = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: ({ signal }) => fetchConversationPendingInput(signal),
    ...polling,
  });

  const [jump, setJump] = useState<(NeedsYouJump & { messageId: string; nonce: number; open: boolean }) | null>(null);
  const jumpCountRef = useRef(0);
  const handleNeedsYouClick = useCallback((card: NeedsYouCard) => {
    const ui = useAskUserQuestionUiStore.getState();
    const action = resolveNeedsYouAction(pendingInputQuery.data, ui.answeredToolUseIds);
    if (action.kind === 'reopen-question') {
      ui.requestReopen(FLYWHEEL_CONVERSATION_NAME);
      return;
    }
    if (!card.messageId) return;
    // The transcript of a selected subagent stands in place of the conversation.
    if (new URLSearchParams(window.location.search).has('subagent')) updateSelectedSubagent(null);
    const nonce = ++jumpCountRef.current;
    requestNeedsYouPassage(card.messageId, card.context ?? null, (outcome) => {
      setJump((now) => (now?.nonce === nonce ? { ...now, state: outcome === 'marked' ? 'done' : outcome } : now));
    });
    setJump({ key: card.key, messageId: card.messageId, nonce, state: 'looking', open: true });
  }, [pendingInputQuery.data]);
  // The message is open: a panel that mounts again must not jump again.
  const handleTargetHandled = () => setJump((now) => now && { ...now, state: 'done', open: false });

  useEffect(() => {
    const interval = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(interval);
  }, []);

  // The header's needs-you indicator navigates here and asks for the block.
  // Consume on mount too: the indicator's request usually lands before this
  // page exists, so the subscription alone would miss it.
  useEffect(() => {
    const reveal = () => {
      const request = consumePendingReveal();
      if (!request) return;
      setTab('status');
      // The tab's content mounts on the next paint, so the scroll waits for it.
      window.requestAnimationFrame(() => {
        // Keys are free text (quotes, `!`), so compare attributes instead of building a selector.
        const card = request.rowKey
          ? [...document.querySelectorAll<HTMLElement>('[data-needs-you-key]')]
              .find((el) => el.getAttribute('data-needs-you-key') === request.rowKey) ?? null
          : null;
        const target = card
          ?? document.querySelector('[data-testid="flywheel-needs-you"]')
          ?? document.querySelector('[data-testid="flywheel-work-link"]');
        target?.scrollIntoView({ block: 'center' });
        if (card) {
          // Mark the card the user came for until they move on (cleared after a few seconds).
          card.setAttribute('data-revealed', 'true');
          window.setTimeout(() => card.removeAttribute('data-revealed'), 4_000);
        }
      });
    };
    reveal();
    return subscribeRevealNeedsYou(reveal);
  }, []);

  const setLeftWidthClamped = useCallback((next: number) => {
    const containerWidth = containerRef.current?.getBoundingClientRect().width || window.innerWidth;
    const maxLeft = Math.max(SPLIT_MIN_LEFT, containerWidth - SPLIT_MIN_RIGHT);
    const clamped = Math.round(Math.min(maxLeft, Math.max(SPLIT_MIN_LEFT, next)));
    leftWidthRef.current = clamped;
    setLeftWidth(clamped);
    try {
      window.localStorage.setItem(FLYWHEEL_SPLIT_STORAGE_KEY, String(clamped));
    } catch {
      // Storage is a convenience; the split still works for this view.
    }
  }, []);

  const handleResizePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = railRef.current?.getBoundingClientRect().width || leftWidthRef.current;
    const onMove = (move: PointerEvent) => setLeftWidthClamped(startWidth + (move.clientX - startX));
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [setLeftWidthClamped]);

  const runChip = unreachable && !status
    ? <StatusBadge tone="destructive" testId="flywheel-run-chip">unreachable</StatusBadge>
    : status?.run === 'running'
      ? <StatusBadge tone="info" testId="flywheel-run-chip">running{status.lastTick ? ` · tick ${status.lastTick.tick}` : ''}</StatusBadge>
      : status?.run === 'paused'
        ? <StatusBadge tone="warning" testId="flywheel-run-chip">paused</StatusBadge>
        : status
          ? <StatusBadge tone="neutral" testId="flywheel-run-chip">idle</StatusBadge>
          : null;

  const freshness = status?.run === 'running' && status.freshness && status.lastTick
    ? <FreshnessBadge freshness={status.freshness} at={status.lastTick.at} nowMs={nowMs} />
    : null;
  // A stalled loop stands before the run chip: it is what one must see first.
  const stalled = status?.freshness === 'stalled';

  return (
    <div ref={containerRef} aria-label="Flywheel page" className="flex h-full w-full flex-col overflow-hidden bg-background @container/flywheel">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-5 py-2.5">
        <Activity className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <div>
          <h1 className="text-sm font-medium text-foreground">Flywheel</h1>
          <p className="text-[11px] text-muted-foreground">The /pan-flywheel loop, derived live from its conversation</p>
        </div>
        {stalled && freshness}
        {runChip}
        {!stalled && freshness}
        {/* How long this run has been up — the conversation's own age. */}
        {status?.run === 'running' && status.conversation && (
          <span className="text-[11px] text-muted-foreground" data-testid="flywheel-elapsed" title={status.conversation.createdAt}>
            running {formatDuration(nowMs - Date.parse(status.conversation.createdAt))}
          </span>
        )}
        {status && (
          <span className="text-[11px] text-muted-foreground" data-testid="flywheel-inflight-count">
            {inFlightCountLabel(status)}
          </span>
        )}
        <FlywheelGitHubPause nowMs={nowMs} />
        <div className="ml-auto flex flex-wrap items-center gap-4">
          <ToggleSwitch
            label="Auto-pickup"
            checked={config?.auto_pickup_backlog ?? false}
            disabled={!config || configMutation.isPending}
            title={AUTO_PICKUP_TITLE}
            onChange={(next) => configMutation.mutate({ auto_pickup_backlog: next })}
          />
          <ToggleSwitch
            label="Require UAT"
            checked={config?.require_uat_before_merge ?? true}
            disabled={!config || configMutation.isPending}
            title={REQUIRE_UAT_TITLE}
            onChange={(next) => configMutation.mutate({ require_uat_before_merge: next })}
          />
          <ToggleSwitch
            label="Merge train"
            checked={config?.merge_train_enabled ?? false}
            disabled={!config || configMutation.isPending}
            title={MERGE_TRAIN_TITLE}
            testId="flywheel-merge-train-switch"
            onChange={(next) => configMutation.mutate({ merge_train_enabled: next })}
          />
        </div>
      </header>
      {configMutation.error && (
        <div className="border-b border-border px-5 py-1.5 text-xs text-destructive" role="alert">{configMutation.error.message}</div>
      )}

      {/* PAN-7060: the split reads the page's own width. Under 840 px the rail stacks above the
          conversation at full width (D16, PAN-5283). From 840 px the stored split width applies,
          capped so the conversation keeps 420 px. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden @[840px]/flywheel:flex-row @[840px]/flywheel:overflow-hidden">
        <section
          ref={railRef}
          className="flex w-full min-w-0 flex-col border-b border-border @[840px]/flywheel:w-[min(var(--fw-left),calc(100cqw-426px))] @[840px]/flywheel:min-w-[360px] @[840px]/flywheel:shrink-0 @[840px]/flywheel:overflow-y-auto @[840px]/flywheel:border-b-0 @[840px]/flywheel:border-r"
          style={{ '--fw-left': `${leftWidth}px` } as CSSProperties}
          aria-label="Flywheel control rail"
        >
          <FlywheelMergeTrainRail onNavigateIssue={onNavigateIssue} onOpenProject={onOpenProject} />
          <FlywheelOrderBookCard bookId={status?.orderBook?.id ?? null} />
          <RailCard
            label="Flywheel"
            ariaLabel="Flywheel run status"
            actions={(
              <div className="flex rounded-md border border-border p-0.5 text-[11px]" role="tablist" aria-label="Flywheel rail tabs">
                {RAIL_TABS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={`rounded-sm px-2.5 py-1 capitalize ${tab === id ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {id}
                  </button>
                ))}
              </div>
            )}
          >
            <div role="tabpanel" aria-label={`Flywheel ${tab}`}>
              {tab === 'status' && (
                <div className="space-y-4">
                  <FlywheelHeadlineStrip orderBook={status?.orderBook ?? null} />
                  <FlywheelStatusPane questions={questions} status={status} unreachable={unreachable} nowMs={nowMs} onNavigateIssue={onNavigateIssue} onNeedsYouClick={handleNeedsYouClick} needsYouJump={jump} />
                </div>
              )}
              {tab === 'state' && <FlywheelStatePane />}
              {tab === 'report' && <FlywheelReportPane />}
              {tab === 'stats' && <FlywheelStatsPanel />}
            </div>
          </RailCard>
        </section>

        <SplitHandle width={leftWidth} onResize={setLeftWidthClamped} onPointerDown={handleResizePointerDown} />

        <div className="min-h-[70vh] min-w-0 flex-1 overflow-hidden @[840px]/flywheel:min-h-0" aria-label="Flywheel conversation column">
          <FlywheelConversationPane onOpenSettings={onOpenSettings} target={jump?.open ? jump : null} onTargetHandled={handleTargetHandled} />
        </div>
      </div>
    </div>
  );
}
