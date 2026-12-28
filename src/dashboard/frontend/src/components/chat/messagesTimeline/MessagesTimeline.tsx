/**
 * MessagesTimeline (PAN-451)
 *
 * Virtualized scrolling message display for the conversation view.
 * Mirrors T3Code's MessagesTimeline pattern using @tanstack/react-virtual.
 *
 * Renders three row types:
 *   - user messages    → right-aligned bubble
 *   - assistant msgs   → left-aligned via ChatMarkdown
 *   - work log groups  → collapsible tool-call list
 *   - working          → animated dot indicator
 *
 * Virtual rows render in normal block flow inside one wrapper translated to
 * the first visible row's offset, so two rows can never overlap while a
 * height measurement is pending. Virtualizer keys are the row id alone; when
 * the row width or `hideToolCalls` changes, every mounted row is re-read from
 * the DOM in the same layout pass instead of calling the virtualizer's
 * `measure()` (PAN-4497).
 */

import {
  useContext,
  useMemo,
  useRef,
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  memo,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, Copy, RotateCcw, XCircle, Search, X } from 'lucide-react';
import { ChatMarkdown, ChatMarkdownSettingsProvider } from '../ChatMarkdown';
import {
  deriveTimelineEntries,
  deriveMessagesTimelineRows,
  findStreamingAssistantRowId,
  estimateMessagesTimelineRowHeight,
  type MessagesTimelineRow,
} from '../MessagesTimeline.logic';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import type { MessagesTimelineProps, RoundMarker } from './types';
import { RoundDivider } from './dividers';
import { TimelineRowRenderer } from './TimelineRowRenderer';
import { forkAnchorsFor } from './forkAnchors';
import { useTimelineJump } from './useTimelineJump';
import { useTranscriptReturn } from './useTranscriptReturn';
import { createVisibleRange, measureVisibleRange } from '../messageBars/visibleRange';
import { MessageBars } from '../messageBars/MessageBars';
import { useBarJump } from '../messageBars/useBarJump';
import { useQuestionsJump } from '../questions/ConversationQuestions';
import { QuestionsLayer } from '../questions/QuestionsLayer';
import { CiteSelectionLayer } from '../citations/CiteSelectionToolbar';
import { CitationTargetContext } from '../../../lib/composerCitations';
import { useConnectionPhase } from '../../../lib/connectionState';
import { useComposerStore } from '../../../lib/composerStore';
import { useConversationBookmarks } from '../bookmarks/ConversationBookmarks';
import { consumeNeedsYouPassage, reportNeedsYouMessageMissing, revealNeedsYouPassage } from '../../../lib/needsYouPassage';
import { WorkEntryRevealContext } from './backgroundTaskOutput';
import {
  ALWAYS_UNVIRTUALIZED_TAIL_ROWS,
  AUTO_SCROLL_THRESHOLD_PX,
  clearSearchHighlights,
  escapeDataAttributeValue,
  extractSearchHighlightTerms,
  getRowSearchText,
  highlightSearchTermsInElement,
} from './helpers';

/** PAN-4558: scrolling within this distance of the top loads the next older page. */
const LOAD_OLDER_THRESHOLD_PX = 400;

/** PAN-5239: a bookmark jump's row flash; a target-message jump's is longer (D8). */
const BOOKMARK_FLASH_MS = 1600;
const TARGET_FLASH_MS = 3000;

// ─── Component ────────────────────────────────────────────────────────────────

export const MessagesTimeline = memo(function MessagesTimeline({
  messages,
  workLog,
  streaming,
  roundMarkers,
  failedMessages,
  onRetryFailed,
  onDiscardFailed,
  onConfirmCommand,
  proposedPlan,
  paneChoice,
  usageLimitEntry,
  answeredPaneChoices,
  onPaneChoiceAnswered,
  onOpenTerminal,
  compactBoundaries,
  compacting,
  conversationName,
  cwd,
  issueId,
  sendNowAvailable,
  agentId,
  subagentByToolUseId,
  onOpenSubagent,
  turnChangesByAssistantMessageId,
  hideToolCalls = false,
  workingPhase,
  targetMessageId,
  targetMessageIndex,
  targetMessageNonce,
  onTargetMessageHandled,
  bookmarksEnabled = false,
  messageBarsEnabled = false,
  citationsEnabled = false,
  editFromHereEnabled = false,
  forkFromHereEnabled = false,
  history,
  onLoadOlder,
  onLoadOlderUntil,
}: MessagesTimelineProps) {
  const connectionPhase = useConnectionPhase();
  // PAN-5852 D-23: finished turns' last assistant rows offer Fork from this response.
  const { anchorIds: forkAnchorIds, lastRowId: forkLastRowId } = forkAnchorsFor(messages, streaming, forkFromHereEnabled && !!conversationName);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  // Width of the rows themselves (`.messagesTimelineInner` caps it at 760px),
  // not the scroll container — see the re-measure effect below (PAN-4497).
  const [rowWidth, setRowWidth] = useState(760);
  // Track whether user has manually scrolled up
  const isPinnedToBottomRef = useRef(true);
  // Set by wheel/touch/pointerdown/keydown — distinguishes a real user scroll
  // from a programmatic scrollTop adjustment. Without this, virtualizer
  // re-measurement after a row is added briefly grows scrollHeight before
  // our auto-scroll catches up, the scroll event fires with
  // distanceFromBottom > threshold, and pinning is lost even though the
  // user never touched the timeline. (Regression of fix in commit 80b33db80.)
  const userScrollIntentRef = useRef(false);
  // Visible state for scroll-to-bottom button
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
  const [searchRenderTick, setSearchRenderTick] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const previousSearchQueryRef = useRef('');
  const handledTargetKeyRef = useRef<string | null>(null);
  const handledRevealNonceRef = useRef<number | null>(null);
  const workEntryReveal = useContext(WorkEntryRevealContext);
  const passageRevealCancelRef = useRef<(() => void) | null>(null);
  const bookmarksCtx = useConversationBookmarks();
  // PAN-7670: only the conversation's own timeline, not the one of a subagent.
  const questionsJump = useQuestionsJump();
  const jumpRequest = bookmarksEnabled ? bookmarksCtx?.jumpRequest ?? null : null;
  const [flash, setFlash] = useState<{ rowId: string; durationMs: number } | null>(null);
  const flashRowId = flash?.rowId ?? null;

  const timelineEntries = useMemo(() => deriveTimelineEntries(messages, workLog), [messages, workLog]);
  // PAN-4558 FR-14: a boundary older than the oldest loaded row would render
  // at the top of a partial history, so show it only once its rows are loaded.
  const visibleCompactBoundaries = useMemo(() => {
    if (!compactBoundaries || !history?.hasOlder) return compactBoundaries;
    const oldestLoaded = timelineEntries.find((entry) => entry.createdAt)?.createdAt;
    if (!oldestLoaded) return compactBoundaries;
    return compactBoundaries.filter((boundary) => boundary.timestamp >= oldestLoaded);
  }, [compactBoundaries, history?.hasOlder, timelineEntries]);
  // Compact boundaries are interleaved (and split work groups) inside
  // deriveMessagesTimelineRows — injecting them here against grouped rows
  // pushed mid-group boundaries to the end of the timeline (PAN-2576).
  const baseRows = useMemo(
    () => deriveMessagesTimelineRows(timelineEntries, streaming, visibleCompactBoundaries),
    [timelineEntries, streaming, visibleCompactBoundaries],
  );
  const rows = useMemo(() => {
    let result = baseRows;

    // Inject proposed plan
    if (proposedPlan) {
      const planRow: MessagesTimelineRow = {
        kind: 'proposed-plan',
        id: `plan-${proposedPlan.id}`,
        createdAt: proposedPlan.createdAt,
        plan: proposedPlan,
      };
      if (proposedPlan.status === 'pending') {
        const workingIdx = result.findIndex(r => r.kind === 'working');
        if (workingIdx >= 0) {
          const copy = [...result];
          copy.splice(workingIdx, 0, planRow);
          result = copy;
        } else {
          result = [...result, planRow];
        }
      } else {
        const copy = [...result];
        const insertIdx = copy.findIndex(r => r.createdAt && r.createdAt > proposedPlan.createdAt);
        if (insertIdx >= 0) {
          copy.splice(insertIdx, 0, planRow);
        } else {
          copy.push(planRow);
        }
        result = copy;
      }
    }

    // Inject compacting indicator at the end
    if (compacting) {
      result = [...result, {
        kind: 'compacting' as const,
        id: 'compacting-indicator',
        createdAt: new Date().toISOString(),
      }];
    }

    // PAN-3113 — the live pane choice menu pins to the end of the timeline
    // (the agent is blocked on it, so it is always the newest thing), followed
    // by any choices answered from the dashboard this mount. A choice whose
    // signature was just answered is filtered out so the answered row replaces
    // it immediately instead of waiting for the feed's next poll.
    const answeredSigs = new Set((answeredPaneChoices ?? []).map((a) => a.signature));
    if (paneChoice && !answeredSigs.has(paneChoice.signature)) {
      result = [...result, {
        kind: 'pending-choice' as const,
        id: `pane-choice-${paneChoice.signature}`,
        createdAt: new Date().toISOString(),
        choice: paneChoice,
      }];
    }
    // PAN-6057 — a usage-limit hold found in the transcript or pane text pins to the end too.
    if (usageLimitEntry && usageLimitEntry.detection && usageLimitEntry.detection !== 'pane-menu') {
      result = [...result, { kind: 'usage-limit' as const, id: `usage-limit-${usageLimitEntry.session}`, createdAt: usageLimitEntry.since, entry: usageLimitEntry }];
    }
    for (const answered of answeredPaneChoices ?? []) {
      result = [...result, {
        kind: 'answered-choice' as const,
        id: `pane-choice-answered-${answered.signature}`,
        createdAt: answered.at,
        answered,
      }];
    }

    return result;
  }, [baseRows, proposedPlan, compacting, paneChoice, usageLimitEntry, answeredPaneChoices]);
  // PAN-6445: only the trailing in-progress assistant row renders as streaming.
  const streamingRowId = findStreamingAssistantRowId(rows, streaming);

  // Index round markers by the row they should follow. A single row can have
  // multiple markers (e.g. two consecutive rounds without any new messages
  // between them) so the lookup is row-id → marker[].
  const markersByAfterId = useMemo(() => {
    const map = new Map<string, RoundMarker[]>();
    if (!roundMarkers || roundMarkers.length === 0) return map;
    for (const marker of roundMarkers) {
      const existing = map.get(marker.afterMessageId);
      if (existing) existing.push(marker);
      else map.set(marker.afterMessageId, [marker]);
    }
    return map;
  }, [roundMarkers]);

  // Split: virtualize all but the last N rows
  const firstUnvirtIdx = Math.max(0, rows.length - ALWAYS_UNVIRTUALIZED_TAIL_ROWS);
  const virtualRows = rows.slice(0, firstUnvirtIdx);
  const tailRows = rows.slice(firstUnvirtIdx);

  const rowVirtualizer = useVirtualizer({
    count: virtualRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => virtualRows[index]!.id,
    estimateSize: (index) =>
      estimateMessagesTimelineRowHeight(virtualRows[index]!, { timelineWidth: rowWidth, hideToolCalls }),
    measureElement: (el) => el.getBoundingClientRect().height,
    useAnimationFrameWithResizeObserver: true,
    overscan: 8,
  });

  // PAN-7204: what is on screen, for the message bars. It sets no state here, so scrolling renders no row.
  const [visibleRange] = useState(createVisibleRange);
  useEffect(() => {
    visibleRange.measureWith(() => measureVisibleRange(scrollContainerRef.current, rows, firstUnvirtIdx, rowVirtualizer.range));
  }, [visibleRange, rows, firstUnvirtIdx, rowVirtualizer]);
  useEffect(() => () => visibleRange.stop(), [visibleRange]);

  // Re-read mounted rows in this layout pass when the row width or the tool-call
  // toggle changes. Do not call measure() here: it drops every cached size, and
  // resizeItem() writes only a changed size, so unchanged rows would fall back to
  // their estimates and overlap (PAN-4497).
  useLayoutEffect(() => {
    rowVirtualizer.elementsCache.forEach((el) => {
      if (!el.isConnected) return;
      rowVirtualizer.resizeItem(rowVirtualizer.indexFromElement(el), el.getBoundingClientRect().height);
    });
  }, [rowVirtualizer, rowWidth, hideToolCalls]);

  // Track the row width for estimates and for the re-measure above.
  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRowWidth(Math.round(el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-scroll when inner content grows (e.g. AI streaming text into existing row)
  // This fires on every height change, complementing the row-count-based effect below.
  useLayoutEffect(() => {
    const inner = innerRef.current;
    const container = scrollContainerRef.current;
    if (!inner) return;
    // PAN-6670: also watch the scroll container. A taller composer shrinks it without
    // changing the content height or firing a scroll event.
    const ro = new ResizeObserver(() => {
      if (isPinnedToBottomRef.current && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
      }
      visibleRange.refresh();
    });
    ro.observe(inner);
    if (container) ro.observe(container);
    return () => ro.disconnect();
  }, [visibleRange]);

  // PAN-4558: keep the visible content still when older rows are prepended.
  // The anchor records the first row and the scroll geometry after every
  // render and scroll; a new first row that pushed the old one down shifts
  // scrollTop by the height the prepend added.
  const prependAnchorRef = useRef<{ firstRowId: string; scrollHeight: number; scrollTop: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const firstRowId = rows[0]?.id;
    const anchor = prependAnchorRef.current;
    if (el && anchor && firstRowId && firstRowId !== anchor.firstRowId && !isPinnedToBottomRef.current
      && rows.some((row) => row.id === anchor.firstRowId)) {
      el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
    }
    prependAnchorRef.current = el && firstRowId
      ? { firstRowId, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      : null;
  }, [rows]);

  // Auto-scroll to bottom when row count changes (new message added)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !isPinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [rows.length, streaming]);

  // Reset scroll pinning when switching conversations. The component is reused
  // across reviewer switches (parent does not remount it), so without this the
  // previous conversation's scrolled-up state leaks in and bails out the
  // auto-scroll effects above.
  useLayoutEffect(() => {
    isPinnedToBottomRef.current = true;
    userScrollIntentRef.current = false;
    setShowScrollToBottom(false);
    const el = scrollContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [conversationName]);

  // Mark user-initiated scroll intent so handleScroll can distinguish a real
  // scroll-up from a transient programmatic-scroll undershoot.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const markIntent = () => { userScrollIntentRef.current = true; };
    el.addEventListener('wheel', markIntent, { passive: true });
    el.addEventListener('touchstart', markIntent, { passive: true });
    el.addEventListener('pointerdown', markIntent);
    el.addEventListener('keydown', markIntent);
    return () => {
      el.removeEventListener('wheel', markIntent);
      el.removeEventListener('touchstart', markIntent);
      el.removeEventListener('pointerdown', markIntent);
      el.removeEventListener('keydown', markIntent);
    };
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    // Scroll virtualizer to last virtual row first (expands its height),
    // then set scrollTop to max to reach the unvirtualized tail rows.
    if (virtualRows.length > 0) {
      rowVirtualizer.scrollToIndex(virtualRows.length - 1, { align: 'end' });
    }
    requestAnimationFrame(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
      }
    });
    isPinnedToBottomRef.current = true;
    userScrollIntentRef.current = false;
    setShowScrollToBottom(false);
  }, [rowVirtualizer, virtualRows.length]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    visibleRange.refresh();
    if (prependAnchorRef.current) {
      prependAnchorRef.current.scrollTop = el.scrollTop;
      prependAnchorRef.current.scrollHeight = el.scrollHeight;
    }
    if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX && history?.hasOlder && !history.loadingOlder) onLoadOlder?.();
    const distanceFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
    const atBottom = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX;
    if (atBottom) {
      // Landing at the bottom always re-pins, regardless of cause.
      isPinnedToBottomRef.current = true;
      userScrollIntentRef.current = false;
      setShowScrollToBottom(false);
    } else if (userScrollIntentRef.current) {
      // Only unpin when the user actually scrolled. Programmatic scrolls that
      // momentarily land short of the bottom (virtualizer re-measurement
      // during streaming) must not unpin — the resize-observer auto-scroll
      // below will catch up on the next tick.
      isPinnedToBottomRef.current = false;
      setShowScrollToBottom(true);
    }
  }, [history?.hasOlder, history?.loadingOlder, onLoadOlder, visibleRange]);

  const searchMatches = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return rows
      .map((row, index) => ({ row, index, text: getRowSearchText(row).toLocaleLowerCase() }))
      .filter((candidate) => candidate.text.includes(query));
  }, [rows, searchQuery]);

  const currentMatch = searchMatches[currentMatchIndex] ?? null;
  const targetMessageRow = useMemo(() => {
    if (!targetMessageId && targetMessageIndex === undefined) return null;
    const byId = targetMessageId
      ? rows.findIndex((row) => row.kind === 'message' && row.message.id === targetMessageId)
      : -1;
    if (byId >= 0) return { row: rows[byId]!, index: byId };
    // PAN-4558: message indexes count from the first loaded row, so they only
    // mean the transcript index once nothing older remains to load.
    if (targetMessageIndex === undefined || history?.hasOlder) return null;
    let messageIndex = 0;
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex]!;
      if (row.kind !== 'message') continue;
      if (messageIndex === targetMessageIndex) return { row, index: rowIndex };
      messageIndex += 1;
    }
    return null;
  }, [rows, targetMessageId, targetMessageIndex, history?.hasOlder]);
  const targetMessageKey = targetMessageId || targetMessageIndex !== undefined
    ? `${targetMessageNonce ?? 'no-nonce'}:${targetMessageId ?? ''}:${targetMessageIndex ?? ''}`
    : null;
  const searchHighlightTerms = useMemo(() => extractSearchHighlightTerms(searchQuery), [searchQuery]);

  const scrollToRow = useCallback((rowIndex: number, rowId: string) => {
    // PAN-6356 (CodeRabbit): any navigation — bookmark, search or target jump
    // — must cancel a prior needs-you passage reveal, not just a newer one.
    passageRevealCancelRef.current?.();
    passageRevealCancelRef.current = null;
    isPinnedToBottomRef.current = false;
    userScrollIntentRef.current = true;
    setShowScrollToBottom(true);

    const scrollRenderedRowIntoView = () => {
      const selector = `[data-search-row-id="${escapeDataAttributeValue(rowId)}"]`;
      const rowEl = scrollContainerRef.current?.querySelector<HTMLElement>(selector);
      rowEl?.scrollIntoView({ block: 'center' });
      setSearchRenderTick((tick) => tick + 1);
    };

    if (rowIndex < firstUnvirtIdx) {
      rowVirtualizer.scrollToIndex(rowIndex, { align: 'center' });
      requestAnimationFrame(scrollRenderedRowIntoView);
      return;
    }

    requestAnimationFrame(scrollRenderedRowIntoView);
  }, [firstUnvirtIdx, rowVirtualizer]);

  const goToMatch = useCallback((nextIndex: number) => {
    if (searchMatches.length === 0) return;
    const normalized = ((nextIndex % searchMatches.length) + searchMatches.length) % searchMatches.length;
    setCurrentMatchIndex(normalized);
    const match = searchMatches[normalized]!;
    scrollToRow(match.index, match.row.id);
  }, [scrollToRow, searchMatches]);

  // PAN-4558: a target outside the loaded window pages older history in until
  // it appears; the effect below then scrolls to it.
  const loadingTargetKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (targetMessageRow || !targetMessageKey || !targetMessageId) return;
    // PAN-7710: rows are there and nothing older is left, so a Needs-you jump ends here.
    if (rows.length > 0 && !history?.hasOlder) reportNeedsYouMessageMissing(targetMessageId);
    if (!history?.hasOlder || !onLoadOlderUntil) return;
    if (loadingTargetKeyRef.current === targetMessageKey) return;
    loadingTargetKeyRef.current = targetMessageKey;
    void onLoadOlderUntil(targetMessageId).then((found) => {
      if (!found) reportNeedsYouMessageMissing(targetMessageId);
    });
  }, [targetMessageRow, targetMessageKey, targetMessageId, rows.length, history?.hasOlder, onLoadOlderUntil]);

  useEffect(() => {
    if (!targetMessageRow || !targetMessageKey) return;
    if (handledTargetKeyRef.current === targetMessageKey) return;
    handledTargetKeyRef.current = targetMessageKey;
    scrollToRow(targetMessageRow.index, targetMessageRow.row.id);
    setFlash({ rowId: targetMessageRow.row.id, durationMs: TARGET_FLASH_MS });
    // PAN-6356: a Flywheel Needs-you jump carries a pending passage request —
    // highlight the item's own passage inside this row, not just the row.
    const request = targetMessageId ? consumeNeedsYouPassage(targetMessageId) : null;
    const scrollRoot = scrollContainerRef.current;
    if (request && scrollRoot) {
      passageRevealCancelRef.current = revealNeedsYouPassage(scrollRoot, targetMessageRow.row.id, request.passage, request.onOutcome);
    }
    onTargetMessageHandled?.();
  }, [targetMessageRow, targetMessageKey, targetMessageId, scrollToRow, onTargetMessageHandled]);

  // PAN-7020: a waiting-strip row asks to reveal its task's work-log entry.
  useEffect(() => {
    const request = workEntryReveal?.request;
    if (!request || handledRevealNonceRef.current === request.nonce) return;
    handledRevealNonceRef.current = request.nonce;
    const index = rows.findIndex((row) => row.kind === 'work' && row.groupedEntries.some((e) => e.id === request.toolUseId));
    if (index === -1) {
      workEntryReveal?.consume(request.nonce);
      return;
    }
    const row = rows[index]!;
    scrollToRow(index, row.id);
    setFlash({ rowId: row.id, durationMs: TARGET_FLASH_MS });
  }, [workEntryReveal?.request, rows, scrollToRow]);

  useEffect(() => () => passageRevealCancelRef.current?.(), []);

  const landOnRow = (index: number, rowId: string) => {
    scrollToRow(index, rowId);
    setFlash({ rowId, durationMs: BOOKMARK_FLASH_MS });
  };
  const jumpThrough = { rows, hasOlder: history?.hasOlder === true, loadOlderUntil: onLoadOlderUntil, land: landOnRow };
  const barJump = useBarJump();
  useTimelineJump({ ...jumpThrough, request: barJump.request, settle: barJump.settle });
  useTimelineJump({ ...jumpThrough, request: messageBarsEnabled ? questionsJump?.request ?? null : null, settle: (nonce, state) => questionsJump?.settle(nonce, state) });
  useTimelineJump({
    ...jumpThrough,
    request: jumpRequest,
    settle: (nonce, state) => { if (state !== 'loading') bookmarksCtx?.resolveJump(nonce, state === 'found'); },
  });

  useTranscriptReturn({
    rows, hasOlder: jumpThrough.hasOlder, loadOlderUntil: onLoadOlderUntil,
    conversationName, scrollRef: scrollContainerRef, scrollToRow,
    unpin: () => {
      isPinnedToBottomRef.current = false;
      userScrollIntentRef.current = true;
      setShowScrollToBottom(true);
    },
  });

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), flash.durationMs);
    return () => clearTimeout(timer);
  }, [flash]);

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchOpen]);

  useEffect(() => {
    if (previousSearchQueryRef.current === searchQuery) return;
    previousSearchQueryRef.current = searchQuery;
    setCurrentMatchIndex(0);
    if (searchMatches[0]) {
      scrollToRow(searchMatches[0].index, searchMatches[0].row.id);
    }
  }, [searchQuery, searchMatches, scrollToRow]);

  useEffect(() => {
    if (currentMatchIndex >= searchMatches.length) {
      setCurrentMatchIndex(Math.max(0, searchMatches.length - 1));
    }
  }, [currentMatchIndex, searchMatches.length]);

  const virtualItems = rowVirtualizer.getVirtualItems();

  useLayoutEffect(() => {
    const root = scrollContainerRef.current;
    if (!root) return;
    clearSearchHighlights(root);
    if (!currentMatch || searchHighlightTerms.length === 0) return;
    const selector = `[data-search-row-id="${escapeDataAttributeValue(currentMatch.row.id)}"]`;
    const rowEl = root.querySelector<HTMLElement>(selector);
    if (rowEl) highlightSearchTermsInElement(rowEl, searchHighlightTerms);
    return () => clearSearchHighlights(root);
  }, [currentMatch, searchHighlightTerms, searchRenderTick, virtualItems.length, tailRows.length]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(true);
        return;
      }
      if (event.key === 'Escape' && searchOpen) {
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(false);
        setSearchQuery('');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [searchOpen]);

  const dedupedVirtualItems = (() => {
    const seen = new Set<number>();
    return virtualItems.filter((item) => {
      if (seen.has(item.index)) return false;
      seen.add(item.index);
      return true;
    });
  })();

  return (
    <ChatMarkdownSettingsProvider>
    <CitationTargetContext.Provider value={citationsEnabled && conversationName ? conversationName : null}>
      <div style={{ position: 'relative', flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <div
        ref={scrollContainerRef}
        className={styles.messagesTimeline}
        data-testid="messages-timeline-scroll"
        onScroll={handleScroll}
        style={{ flex: 1 }}
      >
      <div ref={innerRef} className={styles.messagesTimelineInner}>
        {history?.bounded && <div className={styles.timelineHistoryEdge}>Large conversation: the dashboard keeps recent history in memory and loads older history from the transcript as you scroll up.</div>}
        {history?.loadingOlder && <div className={styles.timelineHistoryEdge}>Loading earlier messages…</div>}
        {!history?.loadingOlder && history?.loadedOlder && !history.hasOlder && (
          <div className={styles.timelineHistoryEdge}>Start of conversation</div>
        )}
        {/* Virtual section — rows stack in normal flow under one translated
            wrapper, so two rows can never overlap while a measurement is
            pending (PAN-4497). */}
        {virtualRows.length > 0 && (
          <div
            style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}
          >
            <div
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${dedupedVirtualItems[0]?.start ?? 0}px)`,
              }}
            >
              {dedupedVirtualItems.map((virtualItem) => {
                const row = virtualRows[virtualItem.index]!;
                const markersForRow = markersByAfterId.get(row.id);
                return (
                  <div
                    key={row.id}
                    data-index={virtualItem.index}
                    data-search-row-id={row.id}
                    data-flash={flashRowId === row.id ? 'true' : undefined}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      display: 'flow-root',
                      background: 'var(--background)',
                      outline: currentMatch?.row.id === row.id || targetMessageRow?.row.id === row.id || flashRowId === row.id ? '2px solid var(--color-primary)' : undefined,
                      outlineOffset: '-2px',
                      borderRadius: 8,
                    }}
                  >
                    <TimelineRowRenderer
                      row={row}
                      isStreaming={streamingRowId !== null && row.id === streamingRowId}
                      editFromHereDisabled={streaming}
                      conversationName={conversationName}
                      cwd={cwd}
                      issueId={issueId}
                      sendNowAvailable={sendNowAvailable}
                      agentId={agentId}
                      subagentByToolUseId={subagentByToolUseId}
                      onOpenSubagent={onOpenSubagent}
                      turnChanges={row.kind === 'message' && row.message.role === 'assistant' ? turnChangesByAssistantMessageId?.get(row.message.id) : undefined}
                      hideToolCalls={hideToolCalls}
                      workingPhase={row.kind === 'working' ? workingPhase : undefined}
                      onConfirmCommand={onConfirmCommand}
                      onOpenTerminal={onOpenTerminal}
                      onPaneChoiceAnswered={onPaneChoiceAnswered}
                      bookmarkable={bookmarksEnabled}
                      citeConversationName={citationsEnabled ? conversationName : undefined}
                      editFromHereConversationName={editFromHereEnabled ? conversationName : undefined}
                      forkFromHereConversationName={row.kind === 'message' && forkAnchorIds.has(row.message.id) ? conversationName : undefined}
                      forkFromHereLastRowId={row.kind === 'message' && forkAnchorIds.has(row.message.id) ? forkLastRowId : undefined}
                    />
                    {markersForRow?.map((marker) => (
                      <RoundDivider
                        key={`marker-${marker.round}-${marker.label ?? ''}`}
                        marker={marker}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Non-virtual tail rows — normal flow */}
        {tailRows.map((row) => {
          const markersForRow = markersByAfterId.get(row.id);
          return (
            <div
              key={row.id}
              data-search-row-id={row.id}
              data-flash={flashRowId === row.id ? 'true' : undefined}
              style={{
                outline: currentMatch?.row.id === row.id || targetMessageRow?.row.id === row.id || flashRowId === row.id ? '2px solid var(--color-primary)' : undefined,
                outlineOffset: '-2px',
                borderRadius: 8,
              }}
            >
              <TimelineRowRenderer
                row={row}
                isStreaming={streamingRowId !== null && row.id === streamingRowId}
                editFromHereDisabled={streaming}
                conversationName={conversationName}
                cwd={cwd}
                issueId={issueId}
                sendNowAvailable={sendNowAvailable}
                agentId={agentId}
                subagentByToolUseId={subagentByToolUseId}
                onOpenSubagent={onOpenSubagent}
                turnChanges={row.kind === 'message' && row.message.role === 'assistant' ? turnChangesByAssistantMessageId?.get(row.message.id) : undefined}
                hideToolCalls={hideToolCalls}
                workingPhase={row.kind === 'working' ? workingPhase : undefined}
                onConfirmCommand={onConfirmCommand}
                onOpenTerminal={onOpenTerminal}
                onPaneChoiceAnswered={onPaneChoiceAnswered}
                bookmarkable={bookmarksEnabled}
                citeConversationName={citationsEnabled ? conversationName : undefined}
                editFromHereConversationName={editFromHereEnabled ? conversationName : undefined}
                forkFromHereConversationName={row.kind === 'message' && forkAnchorIds.has(row.message.id) ? conversationName : undefined}
                forkFromHereLastRowId={row.kind === 'message' && forkAnchorIds.has(row.message.id) ? forkLastRowId : undefined}
              />
              {markersForRow?.map((marker) => (
                <RoundDivider
                  key={`marker-${marker.round}-${marker.label ?? ''}`}
                  marker={marker}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>

    {messageBarsEnabled && conversationName && (
      <MessageBars
        conversationName={conversationName}
        agentId={agentId}
        scrollRef={scrollContainerRef}
        visibleRange={visibleRange}
        messages={messages}
        compactBoundaries={compactBoundaries}
        history={history}
        jump={barJump}
      />
    )}
    {messageBarsEnabled && <QuestionsLayer scrollRef={scrollContainerRef} revealCancelRef={passageRevealCancelRef} visibleRange={visibleRange} />}

    {citationsEnabled && conversationName && (
      <CiteSelectionLayer conversationName={conversationName} rootRef={scrollContainerRef} />
    )}

    {searchOpen && (
      <div
        role="search"
        aria-label="Search conversation"
        style={{
          position: 'absolute',
          top: 12,
          right: 16,
          zIndex: 20,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: 8,
          background: 'var(--popover, var(--background))',
          color: 'var(--foreground)',
          border: '1px solid var(--border)',
          borderRadius: 10,
          boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
        }}
      >
        <Search size={14} />
        <input
          ref={searchInputRef}
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setSearchOpen(false);
              setSearchQuery('');
            } else if (event.key === 'Enter') {
              event.preventDefault();
              goToMatch(currentMatchIndex + (event.shiftKey ? -1 : 1));
            }
          }}
          placeholder="Search conversation…"
          aria-label="Search conversation"
          style={{
            width: 260,
            background: 'var(--input, var(--background))',
            color: 'var(--foreground)',
            border: '1px solid var(--border)',
            borderRadius: 6,
            padding: '5px 8px',
            fontSize: 12,
            outline: 'none',
          }}
        />
        <span style={{ minWidth: 54, textAlign: 'center', fontSize: 12, color: 'var(--muted-foreground)' }}>
          {searchQuery.trim() ? `${searchMatches.length === 0 ? 0 : currentMatchIndex + 1}/${searchMatches.length}` : '0/0'}
        </span>
        <button
          type="button"
          onClick={() => goToMatch(currentMatchIndex - 1)}
          disabled={searchMatches.length === 0}
          title="Previous match"
          aria-label="Previous match"
          style={{ padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: searchMatches.length ? 'pointer' : 'not-allowed' }}
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => goToMatch(currentMatchIndex + 1)}
          disabled={searchMatches.length === 0}
          title="Next match"
          aria-label="Next match"
          style={{ padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: searchMatches.length ? 'pointer' : 'not-allowed' }}
        >
          ↓
        </button>
        <button
          type="button"
          onClick={() => { setSearchOpen(false); setSearchQuery(''); }}
          title="Close search"
          aria-label="Close search"
          style={{ padding: 4, border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer' }}
        >
          <X size={14} />
        </button>
      </div>
    )}

    {/* Failed message outbox — shows messages that failed to send with Retry/Discard */}
    {failedMessages && failedMessages.length > 0 && (
      <div className={styles.failedOutbox}>
        {failedMessages.map((fm) => (
          <div key={fm.id} className={styles.failedMessage}>
            <div className={styles.failedMessageBubble}>
              <ChatMarkdown text={fm.text} cwd={cwd} issueId={issueId} />
            </div>
            <div className={styles.failedMessageActions}>
              <span className={styles.failedMessageLabel}>
                {fm.heldOffline ? 'Waiting to send — will send when the server reconnects'
                  : fm.code === 'cancelled' ? 'Cancelled'
                  : fm.code === 'not-delivered' ? 'Not delivered — resend'
                  : fm.notFoundInTranscript ? 'Not found in transcript'
                  : fm.deliveryUnknown ? 'Delivery not confirmed'
                  : fm.kind === 'command' ? 'Command request failed' : 'Failed to send'}
              </span>
              {fm.error && (
                <span className={styles.failedMessageReason} title={fm.error}>
                  {fm.error}
                </span>
              )}
              {fm.retryable !== false && !(fm.heldOffline && connectionPhase !== 'live') && (
                <button
                  className={styles.failedMessageBtn}
                  onClick={() => onRetryFailed?.(fm.id, fm.text)}
                  title={fm.code === 'cancelled' ? 'Send this message again'
                    : fm.notFoundInTranscript || fm.code === 'not-delivered' ? 'Resend as a new message' : 'Retry sending'}
                >
                  <RotateCcw size={12} />
                  {fm.notFoundInTranscript || fm.code === 'not-delivered' || fm.code === 'cancelled' ? 'Resend' : 'Retry'}
                </button>
              )}
              {fm.heldOffline && (
                <button
                  className={styles.failedMessageBtn}
                  onClick={() => useComposerStore.getState().cancelHeldOffline(fm.id)}
                  title="Don't send this when the server reconnects"
                >
                  <X size={12} />
                  Cancel
                </button>
              )}
              {fm.kind === 'prompt' && (
                <button
                  className={styles.failedMessageBtn}
                  onClick={() => { void navigator.clipboard.writeText(fm.text); }}
                  title="Copy message text"
                >
                  <Copy size={12} />
                  Copy
                </button>
              )}
              <button
                className={styles.failedMessageBtn}
                onClick={() => onDiscardFailed?.(fm.id)}
                title="Discard message"
              >
                <XCircle size={12} />
                Discard
              </button>
            </div>
          </div>
        ))}
      </div>
    )}

    {/* Scroll-to-bottom button — appears when user has scrolled up */}
    {showScrollToBottom && (
      <button
        onClick={scrollToBottom}
        style={{
          position: 'absolute',
          bottom: 12,
          right: 16,
          zIndex: 10,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '6px 12px',
          background: 'var(--color-primary)',
          color: 'var(--color-primary-foreground)',
          border: 'none',
          borderRadius: 20,
          fontSize: 12,
          fontWeight: 700,
          cursor: 'pointer',
          boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
          opacity: 0.95,
        }}
        title="Scroll to bottom"
      >
        <ChevronDown size={14} />
        Bottom
      </button>
    )}
      </div>
    </CitationTargetContext.Provider>
    </ChatMarkdownSettingsProvider>
  );
});
