/**
 * PAN-6143 (WI-8) — the Loop page at /loop: Overdeck's basic loop across
 * every project in three columns — Issues, the Needs-you Queue, and PRs.
 *
 * It reads only client data the dashboard already holds (NFR-1): the Home
 * derivations, the derived issue states, the Needs-you selector and the
 * Decisions. Focus, selection, the project filter and keyboard commands are
 * component state; nothing is stored. Keys are registered only while mounted
 * (FR-17, FR-23). While the page is in view, the app-wide answer popups are
 * held (FR-21): an issue opened over the page in the drawer releases the hold,
 * so "Read the plan" and Open still raise the existing dialogs there.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useDashboardStore } from '../../lib/store';
import { groupLoopIssues, groupLoopPrs, type LoopIssueGroup, type LoopIssueRow, type LoopPrRow, type LoopPrStage } from '../../lib/loop/groups';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { useLoopStart } from '../../lib/loop/useLoopStart';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { gapsOf, needsYouCount, useNeedsYouGaps } from '../../lib/needsYouPush';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { registerShortcut } from '../../lib/shortcuts/registry';
import { useHomeDerivations } from '../../lib/simple/useHomeDerivations';
import { useDecisions } from '../../lib/useDecisions';
import { useSharedTick } from '../../lib/useSharedTick';
import { cn } from '../../lib/utils';
import { matchesWorkQuery } from '../../lib/work/workRoute';
import { navigateToIssue } from '../AgentPillPopoverRow';
import { LoopIssuesColumn } from './LoopIssuesColumn';
import { LoopPrsColumn } from './LoopPrsColumn';
import { LoopQueueColumn, queueItemKind, sortQueueItems, type LoopQueueCommand, type LoopQueuePick } from './LoopQueueColumn';
import { loopShortcutDefs, type LoopKeyHandlers } from './loopShortcuts';

type ColumnIndex = 0 | 1 | 2;

const NARROW_QUERY = '(max-width: 1179px)';
const ISSUE_GROUPS: readonly LoopIssueGroup[] = ['needs', 'progress', 'todo', 'backlog'];
const PR_STAGES: readonly LoopPrStage[] = ['ready', 'fixes', 'review', 'building', 'outside', 'merged'];
const COLUMN_NAMES = ['Issues', 'Queue', 'PRs'] as const;

function subscribeNarrow(onChange: () => void): () => void {
  const mql = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
  if (!mql) return () => {};
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
}

function narrowSnapshot(): boolean {
  return typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY).matches : false;
}

type FilterableRow = { projectKey?: string; derivation: { issue: { identifier: string; title?: string | null } } };

/** PAN-6510: the shared Work filters — one registered project key and the search text. */
function filterGroups<G extends string, R extends FilterableRow>(groups: Record<G, R[]>, project: string | null, query: string): Record<G, R[]> {
  if (!project && !query.trim()) return groups;
  const out = {} as Record<G, R[]>;
  for (const key of Object.keys(groups) as G[]) {
    out[key] = groups[key].filter((row) => (!project || row.projectKey === project)
      && matchesWorkQuery([row.derivation.issue.identifier, row.derivation.issue.title], query));
  }
  return out;
}

function rowKeysIn(column: ColumnIndex): string[] {
  const rows = document.querySelectorAll<HTMLElement>(`[data-testid="loop-col-${column}"] [data-row-key]`);
  return Array.from(rows, (row) => row.dataset.rowKey ?? '');
}

function scrollRowIntoView(column: ColumnIndex, key: string): void {
  const row = Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="loop-col-${column}"] [data-row-key]`))
    .find((el) => el.dataset.rowKey === key);
  row?.scrollIntoView?.({ block: 'nearest' });
}

function KeyHint({ keys, label }: { keys: string[]; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((k) => <span key={k} className="keycap text-[11px]">{k}</span>)}
      {label}
    </span>
  );
}

export function LoopPage({ keyboardShortcutsDisabled = false, project = null, query = '' }: {
  keyboardShortcutsDisabled?: boolean;
  /** PAN-6510: the shared Work project key; null shows every project. */
  project?: string | null;
  /** PAN-6510: the shared Work search text. */
  query?: string;
}) {
  const { derivations, needsItems } = useHomeDerivations();
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const drawerIssueId = useDashboardStore((s) => s.drawer.issueId);
  const decisions = useDecisions();
  const resolver = useProjectResolver();
  const now = useSharedTick();
  const loopStart = useLoopStart();
  const narrow = useSyncExternalStore(subscribeNarrow, narrowSnapshot, () => false);

  // FR-19: Queue first when something is waiting, else Issues; chosen once.
  const [focusedCol, setFocusedCol] = useState<ColumnIndex>(() => (needsItems.length > 0 ? 1 : 0));
  const [selected, setSelected] = useState<[string | null, string | null, string | null]>([null, null, null]);
  const [pick, setPick] = useState<LoopQueuePick | null>(null);
  const [reply, setReply] = useState<LoopQueueCommand | null>(null);
  const [approve, setApprove] = useState<LoopQueueCommand | null>(null);
  const [send, setSend] = useState<LoopQueueCommand | null>(null);
  const seq = useRef(0);

  const projectOf = (issueId: string) => resolver.issue(issueId);
  const allIssueGroups = groupLoopIssues({ derivations, needsItems, projectOf });
  const allPrGroups = groupLoopPrs({ derivations, derivedByIssueId: derivedByIssueId ?? {}, projectOf, now: now.getTime() });
  const issueGroups = filterGroups(allIssueGroups, project, query);
  const prGroups = filterGroups(allPrGroups, project, query);
  const queueItems = sortQueueItems(needsItems.filter((item) => (!project || item.projectKey === project)
    && matchesWorkQuery([item.title, item.issueId], query)));

  const issueRows: LoopIssueRow[] = ISSUE_GROUPS.flatMap((g) => issueGroups[g]);
  const prRows: LoopPrRow[] = PR_STAGES.flatMap((s) => prGroups[s]);
  const keysByColumn: [string[], string[], string[]] = [
    issueRows.map((r) => r.derivation.issue.identifier),
    queueItems.map((item) => item.key),
    prRows.map((r) => r.derivation.issue.identifier),
  ];
  const queueGaps = gapsOf(useNeedsYouGaps(), project);
  const counts = [issueRows.length, needsYouCount(countNeedsYou(queueItems), queueGaps), prRows.length];

  /** The selected key, or the column's first row when the selection is gone. */
  const effectiveKey = (column: ColumnIndex): string | null => {
    const key = selected[column];
    const keys = keysByColumn[column];
    return key && keys.includes(key) ? key : keys[0] ?? null;
  };
  /** Handlers only (reads the DOM): the selected key when its row is on screen, else null. */
  const shownKey = (column: ColumnIndex): string | null => {
    const key = effectiveKey(column);
    return key && rowKeysIn(column).includes(key) ? key : null;
  };
  const selectedIssue = (): LoopIssueRow | undefined => {
    const key = shownKey(0);
    return key ? issueRows.find((r) => r.derivation.issue.identifier === key) : undefined;
  };
  const selectedItem = (): NeedsYouItem | undefined => {
    const key = effectiveKey(1);
    return queueItems.find((item) => item.key === key);
  };

  const select = (column: ColumnIndex, key: string) => {
    setFocusedCol(column);
    setSelected((prev) => {
      const next: [string | null, string | null, string | null] = [...prev];
      next[column] = key;
      return next;
    });
  };
  const command = (setter: (cmd: LoopQueueCommand) => void) => {
    const key = effectiveKey(1);
    if (!key) return;
    seq.current += 1;
    setter({ key, nonce: seq.current });
  };

  const handlers: LoopKeyHandlers = {
    disabled: keyboardShortcutsDisabled,
    columnLeft: () => setFocusedCol((c) => (c > 0 ? ((c - 1) as ColumnIndex) : c)),
    columnRight: () => {
      const row = focusedCol === 0 ? selectedIssue() : undefined;
      if (row?.group === 'needs' && row.queueKey) {
        select(1, row.queueKey);
        return;
      }
      setFocusedCol((c) => (c < 2 ? ((c + 1) as ColumnIndex) : c));
    },
    rowDown: () => moveRow(1),
    rowUp: () => moveRow(-1),
    open: () => {
      if (focusedCol === 1) {
        const item = selectedItem();
        if (!item) return;
        if (queueItemKind(item) === 'question') command(setSend);
        else item.open();
        return;
      }
      const key = shownKey(focusedCol);
      if (key) navigateToIssue(key);
    },
    canStart: () => {
      const row = focusedCol === 0 ? selectedIssue() : undefined;
      return !!row && (row.group === 'todo' || row.group === 'backlog') && loopStart.pendingIssueId === null;
    },
    start: () => {
      const row = selectedIssue();
      if (row) loopStart.start(row.derivation);
    },
    canApprove: () => {
      const item = focusedCol === 1 ? selectedItem() : undefined;
      const kind = item ? queueItemKind(item) : null;
      return kind === 'plan' || kind === 'permission';
    },
    approve: () => command(setApprove),
    canReply: () => {
      const item = focusedCol === 1 ? selectedItem() : undefined;
      const kind = item ? queueItemKind(item) : null;
      return kind === 'plan' || (kind === 'question' && !item?.subject?.pendingAskUserQuestion?.toolUseId.startsWith('codex-approval:'));
    },
    reply: () => command(setReply),
    canPick: (index) => {
      const item = focusedCol === 1 ? selectedItem() : undefined;
      if (!item || queueItemKind(item) !== 'question') return false;
      return (item.subject?.pendingAskUserQuestion?.questions[0]?.options.length ?? 0) > index;
    },
    pick: (index) => command((cmd) => setPick({ ...cmd, optionIndex: index })),
  };

  function moveRow(delta: 1 | -1) {
    const column = focusedCol;
    const keys = rowKeysIn(column);
    if (keys.length === 0) return;
    const current = effectiveKey(column);
    const at = current ? keys.indexOf(current) : -1;
    const next = keys[Math.min(keys.length - 1, Math.max(0, at === -1 ? 0 : at + delta))];
    if (!next) return;
    select(column, next);
    scrollRowIntoView(column, next);
  }

  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });
  useEffect(() => {
    const off = loopShortcutDefs(() => handlersRef.current).map(registerShortcut);
    return () => off.forEach((f) => f());
  }, []);

  // FR-21 / D-14: hold the app-wide answer popups while this page is in view.
  // An issue opened over it in the Advanced drawer releases the hold, so "Read
  // the plan" and Open can raise their dialog there; closing the drawer
  // (which restores /loop with replaceState, no popstate) re-arms it.
  useEffect(() => {
    useLoopPopupHold.getState().setActive(drawerIssueId == null);
  }, [drawerIssueId]);
  useEffect(() => () => useLoopPopupHold.getState().setActive(false), []);

  const columns: Record<ColumnIndex, ReactNode> = {
    0: (
      <LoopIssuesColumn
        groups={issueGroups}
        gaps={queueGaps}
        focused={focusedCol === 0}
        selectedKey={effectiveKey(0)}
        onSelect={(key) => select(0, key)}
        onOpen={navigateToIssue}
        onStart={(row) => loopStart.start(row.derivation)}
        onAnswer={(queueKey) => select(1, queueKey)}
        onGotoPr={(issueId) => select(2, issueId)}
        starting={loopStart.pendingIssueId}
      />
    ),
    1: (
      <LoopQueueColumn
        items={queueItems}
        gaps={queueGaps}
        decisions={decisions}
        focused={focusedCol === 1}
        selectedKey={effectiveKey(1)}
        onSelect={(key) => select(1, key)}
        pick={pick}
        focusReplyNonce={reply}
        approveNonce={approve}
        sendNonce={send}
      />
    ),
    2: (
      <LoopPrsColumn
        groups={prGroups}
        focused={focusedCol === 2}
        selectedKey={effectiveKey(2)}
        onSelect={(key) => select(2, key)}
        onOpen={navigateToIssue}
      />
    ),
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col', narrow ? 'px-3 pt-4' : 'px-6 pt-5')} data-testid="loop-page">
      <div className="flex flex-wrap items-end gap-4">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold leading-tight text-foreground">Loop</h1>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            Issues go in. Agents ask you things. Pull requests come out. Every connected project, on one screen.
          </p>
        </div>
      </div>

      {narrow ? (
        <div role="tablist" aria-label="Loop columns" className="mt-3 flex gap-0.5 border-b border-border">
          {COLUMN_NAMES.map((name, index) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={focusedCol === index}
              onClick={() => setFocusedCol(index as ColumnIndex)}
              className={cn(
                '-mb-px border-b-2 px-3 py-[7px] text-[13px]',
                focusedCol === index ? 'border-foreground font-medium text-foreground' : 'border-transparent text-muted-foreground',
              )}
            >
              {name}
              <span className="ml-1 text-[11.5px] text-muted-foreground">{counts[index]}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        className={cn(
          'mt-4 grid min-h-0 flex-1 gap-4',
          narrow ? 'mt-2.5 grid-cols-1' : 'grid-cols-[minmax(0,1fr)_minmax(0,1.12fr)_minmax(0,1fr)]',
        )}
      >
        {narrow ? columns[focusedCol] : (
          <>
            {columns[0]}
            {columns[1]}
            {columns[2]}
          </>
        )}
      </div>

      <div aria-label="Keyboard shortcuts" className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 px-0.5 pb-3 pt-2.5 text-[11.5px] text-muted-foreground">
        <KeyHint keys={['←', '→']} label="column" />
        <KeyHint keys={['↑', '↓']} label="or J K move" />
        <KeyHint keys={['↵']} label="open" />
        <KeyHint keys={['S']} label="start issue" />
        <KeyHint keys={['1–9']} label="pick an answer" />
        <KeyHint keys={['R']} label="type a reply" />
        <KeyHint keys={['A']} label="allow once / approve plan" />
        <KeyHint keys={['Esc']} label="back" />
      </div>
    </div>
  );
}
