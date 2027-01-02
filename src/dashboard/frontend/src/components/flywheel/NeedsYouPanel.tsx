/**
 * The panel under the top bar's "Needs you" button (PAN-8026 WI-2). It groups the
 * items by project. The title of a row opens its subject through `item.open()`;
 * "Answer" opens the question card under the row, one at a time, so that a list of
 * hundreds stays short. It is a dialog and no menu: the arrow keys of a menu would
 * take the keys of the card's text box.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';

import { needsYouGapLine, type IssueStateGaps } from '../../lib/needsYouPush';
import { issueOpenedBy, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { openActivityFeed } from '../../lib/activityFeedRoute';
import { waitingTime } from '../../lib/formatRelativeTime';
import { useNow } from '../../hooks/useNow';
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState';
import { RowButton } from '../home/sheet/RowButton';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { isAnsweredOnCard } from '../needsYou/DecisionAnswer';
import { GapLine } from '../needsYou/GapLine';
import { hasRowActions, NeedsYouRowActions } from '../needsYou/NeedsYouRowActions';
import { QuestionCard } from '../needsYou/QuestionCard';
import { useReturnFocus, useViewportConstraint } from '../shared/ContextMenu';

const OTHER_GROUP = 'Other';

interface ItemGroup {
  name: string;
  items: NeedsYouItem[];
}

function groupByProject(items: readonly NeedsYouItem[], projectName: ReadonlyMap<string, string>): ItemGroup[] {
  const groups = new Map<string, NeedsYouItem[]>();
  for (const item of items) {
    const name = item.projectKey ? projectName.get(item.projectKey) ?? item.projectKey : OTHER_GROUP;
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  const named = [...groups].filter(([name]) => name !== OTHER_GROUP);
  const other = groups.get(OTHER_GROUP);
  return [...named, ...(other ? [[OTHER_GROUP, other] as const] : [])].map(([name, groupItems]) => ({
    name,
    items: groupItems,
  }));
}

/** PAN-5293 F-D23: "<ask> · waiting for <time>" when the item knows since when it waits. */
function NeedsYouRowSubline({ item }: { item: NeedsYouItem }) {
  const now = useNow(60_000);
  const waiting = waitingTime(item.since, now);
  return (
    <span className="block truncate text-[11.5px] text-muted-foreground" data-testid="needs-you-row-subline">
      {item.ask}
      {waiting && ` · waiting for ${waiting}`}
    </span>
  );
}

const ROW_BUTTON_CLASS =
  'rounded px-3 py-1.5 text-left text-xs focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground';

function PanelRow({ item, open, onToggle, onClose }: { item: NeedsYouItem; open: boolean; onToggle: () => void; onClose: () => void }) {
  const opened = issueOpenedBy(item);
  const props = { 'data-testid': 'needs-you-row', className: `flex min-w-0 flex-1 items-center gap-2 ${ROW_BUTTON_CLASS}` };
  const openItem = () => {
    onClose();
    item.open();
  };
  const content = (
    <>
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-state-needs-you" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{item.title}</span>
        <NeedsYouRowSubline item={item} />
      </span>
    </>
  );
  const title = opened
    ? <IssueAnchor {...props} issueId={opened} onOpen={openItem}>{content}</IssueAnchor>
    : <button {...props} type="button" onClick={openItem}>{content}</button>;
  return (
    <div>
      <div className="flex items-center gap-1.5 pr-3">
        {item.issueId ? <IssuePeek issueId={item.issueId}>{title}</IssuePeek> : title}
        {isAnsweredOnCard(item) && (
          <RowButton expanded={open} label={`Answer ${item.title}`} onClick={onToggle}>Answer</RowButton>
        )}
      </div>
      {/* An open card has these buttons itself. */}
      {!open && hasRowActions(item) && (
        <div className="flex flex-wrap gap-1.5 pb-1.5 pl-[26px] pr-3 empty:hidden" data-testid="needs-you-row-actions">
          <NeedsYouRowActions item={item} onLeave={onClose} />
        </div>
      )}
      {open && <QuestionCard item={item} onLeave={onClose} className="mb-2 ml-[26px] mr-3 mt-1" />}
    </div>
  );
}

export function NeedsYouPanel({ items, gaps, onClose, returnFocusRef }: {
  items: readonly NeedsYouItem[];
  gaps: IssueStateGaps;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  // The key stays when its item is answered, so that a failed answer comes back with its card open.
  const [openKey, setOpenKey] = useState(() => items.find(isAnsweredOnCard)?.key ?? null);
  useReturnFocus(panelRef, returnFocusRef);
  useViewportConstraint(panelRef);

  useEffect(() => panelRef.current?.focus(), []);
  useEffect(() => {
    // An answered row takes the focused button with it; the keyboard stays in the panel.
    if (document.activeElement === document.body) panelRef.current?.focus();
  }, [items]);

  const groups = groupByProject(items, new Map((Array.isArray(projects) ? projects : []).map((p) => [p.key, p.name || p.key])));
  const gapLine = needsYouGapLine(gaps);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Needs you"
      tabIndex={-1}
      data-testid="needs-you-panel"
      className="absolute right-0 top-full z-50 mt-1.5 max-h-[min(70vh,640px)] w-[420px] max-w-[calc(100vw-1rem)] overflow-y-auto overflow-x-hidden rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-floating outline-none"
      onKeyDown={(event) => {
        // The card's text box gave the focus up on this Escape.
        if (event.key === 'Escape' && event.defaultPrevented) panelRef.current?.focus();
      }}
    >
      <div className="eyebrow px-2 pb-1 pt-1.5">Needs you · all projects</div>
      {gapLine && (
        <div className="px-3 py-1.5 text-xs text-muted-foreground" data-testid="needs-you-pending"><GapLine gaps={gaps} onOpen={onClose} /></div>
      )}
      {items.length === 0 ? (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">{gapLine ? 'Nothing known needs you right now.' : 'Nothing needs you right now.'}</div>
      ) : (
        groups.map((group) => (
          <div key={group.name} role="group" aria-label={group.name} data-testid="needs-you-group">
            <div className="px-3 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">{group.name}</div>
            {group.items.map((item) => (
              <PanelRow
                key={item.key}
                item={item}
                open={item.key === openKey && isAnsweredOnCard(item)}
                onToggle={() => setOpenKey(item.key === openKey ? null : item.key)}
                onClose={onClose}
              />
            ))}
          </div>
        ))
      )}
      <div role="separator" className="my-1 h-px bg-border" />
      <button
        type="button"
        className={`block w-full ${ROW_BUTTON_CLASS}`}
        onClick={() => {
          onClose();
          openActivityFeed();
        }}
      >
        Open Activity
      </button>
    </div>
  );
}
