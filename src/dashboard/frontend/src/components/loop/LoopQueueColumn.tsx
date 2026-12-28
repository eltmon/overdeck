/**
 * PAN-6143 (WI-6, FR-11..FR-14, D-6) — the Loop page's Queue column: every
 * Needs-you item, oldest first, answered in place where it is answerable
 * today — a question through the shared answer form, a plan through
 * `postPlanAction`, a single structured permission request through
 * `respondToChannelPermission` — and otherwise opened where it is answered
 * today (`item.open()`, PAN-6014). The Loop adds a place and keys, nothing new.
 *
 * Keyboard commands from the page arrive as `{ key, nonce }`: a row acts only
 * on a command addressed to its own key, and only when the nonce changes.
 * Enter on a row that is not a question is the page's job (`item.open()`).
 *
 * PAN-6511: the per-kind answer body moved to `needsYou/DecisionAnswer.tsx`
 * so the Board can reuse it; `queueItemKind` and its type re-export from
 * there so this module's own consumers need no import change.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useState } from 'react';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { Decision } from '../../lib/useDecisions';
import { useSharedTick } from '../../lib/useSharedTick';
import { DecisionAnswer, queueItemKind, type LoopQueueItemKind } from '../needsYou/DecisionAnswer';
import { GapLine } from '../needsYou/GapLine';
import { type IssueStateGaps, needsYouCount, needsYouGapLine, NO_ISSUE_STATE_GAPS } from '../../lib/needsYouPush';
import { LoopColumn, LoopEmpty, LoopRow } from './LoopColumn';

export { queueItemKind };
export type { LoopQueueItemKind };

export interface LoopQueueCommand {
  key: string;
  nonce: number;
}

export interface LoopQueuePick extends LoopQueueCommand {
  optionIndex: number;
}

/** FR-11: oldest `since` first; items without `since` last; otherwise the selector's order. */
export function sortQueueItems(items: readonly NeedsYouItem[]): NeedsYouItem[] {
  const at = (item: NeedsYouItem) => {
    const ms = item.since ? Date.parse(item.since) : NaN;
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  return items
    .map((item, index) => ({ item, index, at: at(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map(({ item }) => item);
}

/** The item's title without the `<ID> — ` prefix the selector adds; the kind line already shows the ID. */
function rowTitle(item: NeedsYouItem): string {
  const prefix = item.issueId ? `${item.issueId} — ` : null;
  return prefix && item.title.startsWith(prefix) ? item.title.slice(prefix.length) : item.title;
}

function nonceFor(command: LoopQueueCommand | null, key: string): number | undefined {
  return command && command.key === key ? command.nonce : undefined;
}

const WORD: Record<LoopQueueItemKind, string> = {
  question: 'Question',
  plan: 'Plan approval',
  permission: 'Permission',
  open: 'Needs you',
};

function wordFor(item: NeedsYouItem, kind: LoopQueueItemKind): string {
  if (kind !== 'open') return WORD[kind];
  if (item.kind === 'flywheel') return 'Flywheel';
  if (item.subject?.permissionView !== undefined || (item.subject?.permissionRequestIds.length ?? 0) > 0) return 'Permission';
  return WORD.open;
}

interface QueueRowProps {
  item: NeedsYouItem;
  decisions: readonly Decision[];
  selected: boolean;
  onSelect(key: string): void;
  now: Date;
  error: string | undefined;
  onError(toolUseId: string, message: string | undefined): void;
  pick: { optionIndex: number; nonce: number } | null;
  replyNonce: number | undefined;
  approveNonce: number | undefined;
  sendNonce: number | undefined;
}

function QueueRow({ item, decisions, selected, onSelect, now, error, onError, pick, replyNonce, approveNonce, sendNonce }: QueueRowProps) {
  const kind = queueItemKind(item);
  const age = formatRelativeTime(item.since, now);
  return (
    <LoopRow
      testId="loop-queue-row"
      rowKey={item.key}
      data={{ 'data-queue-key': item.key, 'data-kind': kind }}
      selected={selected}
      onSelect={onSelect}
      tone="needs-you"
      kind={(
        <>
          <span className="font-medium text-state-needs-you">{wordFor(item, kind)}</span>
          {item.issueId ? <><span aria-hidden>·</span><span className="font-mono-ui text-[11px] text-body-foreground">{item.issueId}</span></> : null}
          {age ? <><span aria-hidden>·</span><span>{age}</span></> : null}
        </>
      )}
      title={rowTitle(item)}
      body={(
        <DecisionAnswer
          item={item}
          decisions={decisions}
          error={error}
          onError={onError}
          pick={pick}
          replyNonce={replyNonce}
          approveNonce={approveNonce}
          sendNonce={sendNonce}
        />
      )}
    />
  );
}

export interface LoopQueueColumnProps {
  items: readonly NeedsYouItem[];
  /** PAN-7255: projects whose issues may be missing from `items`. */
  gaps?: IssueStateGaps;
  decisions: readonly Decision[];
  focused: boolean;
  selectedKey: string | null;
  onSelect(key: string): void;
  pick: LoopQueuePick | null;
  focusReplyNonce: LoopQueueCommand | null;
  approveNonce: LoopQueueCommand | null;
  sendNonce: LoopQueueCommand | null;
}

export function LoopQueueColumn({ items, gaps = NO_ISSUE_STATE_GAPS, decisions, focused, selectedKey, onSelect, pick, focusReplyNonce, approveNonce, sendNonce }: LoopQueueColumnProps) {
  const now = useSharedTick();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setError = (toolUseId: string, message: string | undefined) => {
    setErrors((prev) => {
      if (prev[toolUseId] === message) return prev;
      const next = { ...prev };
      if (message === undefined) delete next[toolUseId];
      else next[toolUseId] = message;
      return next;
    });
  };
  const sorted = sortQueueItems(items);
  const gapLine = needsYouGapLine(gaps);

  return (
    <LoopColumn
      index={1}
      title="Queue"
      count={needsYouCount(countNeedsYou(items), gaps)}
      focused={focused}
      sub="Every question, plan and permission waiting on you. Answer here; the agent carries on."
    >
      {gapLine && <p className="px-3.5 pt-2.5 text-xs text-muted-foreground" data-testid="loop-queue-gap"><GapLine gaps={gaps} /></p>}
      {sorted.length === 0 ? (
        <LoopEmpty title={gapLine ? 'Nothing known is waiting on you' : 'Nothing is waiting on you'} detail="New questions, plans and permissions land here." />
      ) : (
        sorted.map((item) => {
          const toolUseId = item.subject?.pendingAskUserQuestion?.toolUseId;
          return (
            <QueueRow
              key={item.key}
              item={item}
              decisions={decisions}
              selected={selectedKey === item.key}
              onSelect={onSelect}
              now={now}
              error={toolUseId ? errors[toolUseId] : undefined}
              onError={setError}
              pick={pick && pick.key === item.key ? { optionIndex: pick.optionIndex, nonce: pick.nonce } : null}
              replyNonce={nonceFor(focusReplyNonce, item.key)}
              approveNonce={nonceFor(approveNonce, item.key)}
              sendNonce={nonceFor(sendNonce, item.key)}
            />
          );
        })
      )}
    </LoopColumn>
  );
}
