/**
 * PAN-7110 WI-9: the details card of a conversation row (FR-2, FR-10; D-13).
 * The list renders one card in a portal. It shows the full title, the path of
 * sources, and every fact of the row that the row itself no longer spells out
 * (branch, tokens, lane title, the name).
 *
 * It opens after 550 ms of hover on a title or lane key (a tooltip), or from
 * the menu item "Full name and details" or `i` on a focused row (a dialog
 * that stays until Escape, a scroll or a click elsewhere; Escape returns
 * focus to the row). The open card lives in a small store, so rows open it
 * without new props on the memoized row.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { connectionBreakText } from '@overdeck/contracts';
import { create } from 'zustand';
import { useMoneyFormat, formatCost } from '../../lib/displayCurrency';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { useNow } from '../../hooks/useNow';
import { useDashboardStore } from '../../lib/store';
import { localSession, useConnectionBreak } from '../../lib/useConnectionBreak';
import { useHeldSession } from '../../lib/useUsageLimitHoldEntry';
import { displayParentId } from './conversation-tree';
import type { Conversation } from './conversation-types';
import { formatTokens, shortHarness } from './conversationMeta';
import { resolveConversationStatus } from './conversationStatus';
import { LANE_ROLE_WORD, verdictBadgeText } from './laneBadge';
import { isOfflineLinked } from './LinkedConversationRow';
import { conversationModelLabel } from './modelLabels';
import css from './styles/conversation-thread.module.css';

/** How long the pointer rests on a title or lane key before the card opens. */
export const DETAILS_HOVER_MS = 550;

interface DetailsCardState {
  /** The conversation the card shows, by name. */
  name: string | null;
  /** The row the card sits beside, and that Escape returns focus to. */
  anchor: HTMLElement | null;
  /** Opened by the menu or `i`: it stays until Escape, a scroll or a click elsewhere. */
  pinned: boolean;
  openedAt: number;
  show: (name: string, anchor: HTMLElement, pinned: boolean) => void;
  hide: () => void;
}

export const useDetailsCardStore = create<DetailsCardState>((set) => ({
  name: null,
  anchor: null,
  pinned: false,
  openedAt: 0,
  show: (name, anchor, pinned) => set({ name, anchor, pinned, openedAt: performance.now() }),
  hide: () => set({ name: null, anchor: null, pinned: false }),
}));

let hoverTimer: ReturnType<typeof setTimeout> | null = null;

/** A pointer came to rest on a title or lane key: open the hover card after 550 ms. */
export function detailsHoverStart(name: string, anchor: HTMLElement | null): void {
  if (!anchor || useDetailsCardStore.getState().pinned) return;
  if (hoverTimer) clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    hoverTimer = null;
    // A scroll can unmount the row before the timer fires, with no pointer leave: then open nothing.
    if (anchor.isConnected) useDetailsCardStore.getState().show(name, anchor, false);
  }, DETAILS_HOVER_MS);
}

/** The pointer left: cancel a pending hover card and close an open one. A pinned card stays. */
export function detailsHoverEnd(): void {
  if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
  if (!useDetailsCardStore.getState().pinned) useDetailsCardStore.getState().hide();
}

/** The menu item or `i`: open the card pinned, or close it when it already shows this row. */
export function toggleDetailsCard(name: string, anchor: HTMLElement | null): void {
  if (!anchor) return;
  // A pending hover must not replace the pinned card a moment later.
  if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
  const state = useDetailsCardStore.getState();
  if (state.name === name && state.pinned) state.hide();
  else state.show(name, anchor, true);
}

interface PathStep { title: string }

/** The sources of `conv`, oldest first, and how `conv` relates to the last one. */
function sourcePath(conv: Conversation, byId: ReadonlyMap<number, Conversation>): { steps: PathStep[]; relation: string | null } {
  const steps: PathStep[] = [];
  const seen = new Set<number>([conv.id]);
  // `child` is the conversation whose parent is being resolved, so a missing source is named
  // from that conversation's own stored label (an archived first source, D-9).
  let child = conv;
  let parentId = displayParentId(conv, byId);
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) {
      steps.unshift({ title: child.originalParentLabel ?? child.parentConversationName ?? `conversation ${parentId}` });
      break;
    }
    steps.unshift({ title: parent.title ?? parent.name });
    child = parent;
    parentId = displayParentId(parent, byId);
  }
  if (steps.length === 0) return { steps, relation: null };
  const builder = conv.criticOfConversationId;
  const relation = builder !== null && builder !== undefined && byId.has(builder) ? 'Critic of the line above'
    : conv.laneKey ? 'Lane of the line above'
      : 'Continued from the line above';
  return { steps, relation };
}

export function conversationFacts(conv: Conversation, status: { label: string }, now: Date, money: (usd: number) => string): Array<[string, string]> {
  const facts: Array<[string, string | null | undefined | false]> = [
    ['Status', status.label],
    ['Lane', conv.laneKey ? `${conv.laneRole ? `${LANE_ROLE_WORD[conv.laneRole]} ` : ''}${conv.laneKey}, iteration ${conv.laneIteration ?? 1}` : null],
    ['Task', conv.laneKey ? conv.title : null],
    ['Run', conv.laneKey ? conv.gauntletRun : null],
    ['Verdict', conv.laneVerdict ? verdictBadgeText(conv.laneVerdict).replace(/_/g, ' ') : null],
    ['Critic says', conv.laneLatestVerdict ? verdictBadgeText(conv.laneLatestVerdict).replace(/_/g, ' ') : null],
    ['Report', conv.laneReport?.status],
    // A lane's single line has no meta line, so these live here for it (and for every row).
    ['Pull request', conv.pullRequest ? `${conv.pullRequest.repository} #${conv.pullRequest.number}${(conv.pullRequestCount ?? 1) > 1 ? ` (+${(conv.pullRequestCount ?? 1) - 1} more)` : ''}` : null],
    ['Schedule', conv.nextScheduledRunAt ? `next run ${new Date(conv.nextScheduledRunAt).toLocaleString()}` : null],
    ['Error', conv.spawnError || (conv.forkStatus === 'failed' ? conv.forkError || 'Fork failed' : null)],
    ['Model', `${conversationModelLabel(conv.model) ?? 'not recorded'} in ${shortHarness(conv.harness ?? 'claude-code')}`],
    ['Last activity', formatRelativeTime(conv.lastActivityAt ?? conv.lastAttachedAt ?? conv.createdAt, now)],
    ['Changes', conv.changeTotals && conv.changeTotals.files > 0 ? `+${conv.changeTotals.additions} −${conv.changeTotals.deletions}` : null],
    ['Cost', conv.totalCost !== undefined && conv.totalCost > 0 ? money(conv.totalCost) : null],
    ['Tokens', conv.totalTokens !== undefined && conv.totalTokens > 0 ? formatTokens(conv.totalTokens) : null],
    ['Branch', conv.branch],
    ['Machine', conv.origin === 'linked' ? `${conv.machineLabel ?? 'another machine'}${isOfflineLinked(conv) ? `, offline${conv.savedCopyName ? '' : ', no saved copy'}` : ''}` : null],
    ['Handoff', conv.forkFallbackReason ? `Failed (${conv.forkFallbackReason}). It started from a summary instead.` : null],
    ['Archived', (conv as Conversation & { archivedAt?: string | null }).archivedAt ? 'Yes' : null],
    ['Name', conv.name],
  ];
  return facts.filter((fact): fact is [string, string] => typeof fact[1] === 'string' && fact[1].length > 0);
}

/** Right of the list, else left of it, else below the row; always inside the window. */
function placeCard(anchor: HTMLElement, card: HTMLElement): { left: number; top: number } {
  const row = anchor.getBoundingClientRect();
  const frame = (anchor.closest('[data-component="conversation-list-rows"]') ?? anchor).getBoundingClientRect();
  const width = card.offsetWidth;
  const height = card.offsetHeight;
  const side = frame.right + width + 8 < window.innerWidth ? frame.right + 6 : frame.left - width - 6 > 0 ? frame.left - width - 6 : null;
  if (side !== null) return { left: side, top: Math.max(8, Math.min(row.top, window.innerHeight - height - 8)) };
  const top = row.bottom + height + 12 < window.innerHeight ? row.bottom + 6 : Math.max(8, row.top - height - 6);
  return { left: Math.max(8, Math.min(row.left, window.innerWidth - width - 8)), top };
}

/**
 * The one card the list renders. `conversations` is the list's own read; `overlay` adds the same
 * agent-request and pane-choice overlays the rows show, applied only while the card is open.
 */
export function ConversationDetailsCard({ conversations: listRows, archivedRows = [], overlay }: {
  conversations: readonly Conversation[];
  archivedRows?: readonly Conversation[];
  overlay?: (rows: Conversation[]) => Conversation[];
}) {
  const { name, anchor, pinned, openedAt, hide } = useDetailsCardStore();
  const conversations = name ? [...(overlay ? overlay([...listRows]) : listRows), ...archivedRows] : listRows;
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const now = useNow(60_000);
  const { display } = useMoneyFormat();
  const isCompacting = useDashboardStore((s) => (name ? s.conversationsCompactingByName?.[name] ?? false : false));
  const isAwaitingPermission = useDashboardStore((s) => (name ? s.conversationsAwaitingPermissionByName?.[name] ?? false : false));
  const conv = name ? conversations.find((c) => c.name === name) ?? null : null;
  const limitEntry = useHeldSession(conv?.tmuxSession ?? '');
  const connectionBreak = useConnectionBreak(localSession(conv));

  useLayoutEffect(() => {
    if (!conv || !anchor || !cardRef.current) { setPosition(null); return; }
    setPosition(placeCard(anchor, cardRef.current));
  }, [conv, anchor]);

  useEffect(() => {
    if (!name) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const returnTo = useDetailsCardStore.getState().pinned ? useDetailsCardStore.getState().anchor : null;
      hide();
      returnTo?.focus({ preventScroll: true });
    };
    const onScroll = (event: Event) => {
      if (cardRef.current?.contains(event.target as Node)) return;
      if (performance.now() - openedAt > 300) hide();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) hide();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [name, openedAt, hide]);

  if (!conv || !anchor) return null;
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const { steps, relation } = sourcePath(conv, byId);
  const status = resolveConversationStatus({ ...conv, isAwaitingPermission, isCompacting, usageLimited: limitEntry !== null, connectionBreak: connectionBreak && connectionBreakText(connectionBreak), offlineLinked: isOfflineLinked(conv), nowMs: now.getTime() });
  const facts = conversationFacts(conv, status, now, (usd) => formatCost(usd, { mode: 'compact' }, display));
  const title = conv.title ?? conv.name;
  return createPortal(
    <div
      ref={cardRef}
      role={pinned ? 'dialog' : 'tooltip'}
      aria-label={pinned ? `Details of ${title}` : undefined}
      data-testid="conversation-details-card"
      className={css.details}
      style={{ position: 'fixed', left: position?.left ?? -9999, top: position?.top ?? -9999 }}
    >
      <strong>{title}</strong>
      {steps.length > 0 && (
        <ol className={css.path} data-testid="details-path">
          {steps.map((step, index) => <li key={index}>{step.title}</li>)}
          <li className={css.pathMe}>{relation}</li>
        </ol>
      )}
      <dl className={css.facts}>
        {facts.map(([key, value]) => (
          <div key={key} data-fact={key}><dt>{key}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </div>,
    document.body,
  );
}
