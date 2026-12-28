/**
 * The top bar's "Needs you · N" button and menu (PAN-5292 WI-E2, FR-E3, E-D18).
 *
 * N is `countNeedsYou(useNeedsYouItems())` — the one needs-you list every surface
 * shares (PAN-5287 D-8), so the top bar and the Home page agree. The button is
 * always present: "Needs you · 0" renders neutral, and amber appears only when
 * something is waiting. Until every source has answered once (PAN-7795), it is
 * neutral and shows this browser's last complete number in grey, or none, in the
 * width of the number to come. The menu groups the items by project and each row opens
 * its own subject through `item.open()`; a row with a target opens it (PAN-5684).
 *
 * This is aggregate chrome (docs/DASHBOARD-ARCHITECTURE.md "Render discipline
 * (PAN-4560)"): it must stay a leaf and never move into AppChrome or App.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { keepNeedsYouCount, lastNeedsYouCount, needsYouCount, needsYouGapLine, stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { openActivityFeed } from '../../lib/activityFeedRoute';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { useNow } from '../../hooks/useNow';
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState';
import { GapLine } from '../needsYou/GapLine';
import { hasRowActions, NeedsYouRowActions } from '../needsYou/NeedsYouRowActions';
import { MenuItemButton, MenuSeparator, MenuSurface } from '../shared/ContextMenu';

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

/** PAN-5293 F-D23: "<ask> · waiting <relative>" when the item knows since when it waits. */
function NeedsYouRowSubline({ item }: { item: NeedsYouItem }) {
  const now = useNow(60_000);
  const waiting = item.since ? formatRelativeTime(item.since, now) : '';
  return (
    <span className="block truncate text-[11.5px] text-muted-foreground" data-testid="needs-you-row-subline">
      {item.ask}
      {waiting && ` · waiting ${waiting}`}
    </span>
  );
}

export function NeedsYouIndicator() {
  const items = useNeedsYouItems();
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  const [open, setOpen] = useState(false);
  const [lastCount] = useState(lastNeedsYouCount);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const groups = useMemo(() => {
    const projectName = new Map((Array.isArray(projects) ? projects : []).map((p) => [p.key, p.name || p.key]));
    return groupByProject(items, projectName);
  }, [items, projects]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const count = countNeedsYou(items);
  const gaps = useNeedsYouGaps();
  const gapLine = needsYouGapLine(gaps);
  const shown = needsYouCount(count, gaps);
  const reading = stillReading(gaps);
  useEffect(() => {
    // Only a complete number is a plain one.
    if (typeof shown === 'number') keepNeedsYouCount(shown);
  }, [shown]);
  const alert = count > 0 && !reading;
  const lastTime = lastCount === null ? '' : ` Last time it was ${lastCount}.`;
  const label = reading
    ? `${gapLine}${lastTime}`
    : shown === '–' ? gapLine! : `${count} thing${count === 1 ? '' : 's'} need you${gapLine ? `. ${gapLine}` : ''}`;
  const tone = alert
    ? 'badge-border-state-needs-you badge-bg-state-needs-you'
    : 'border-border bg-card';

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={reading ? label : gapLine ?? undefined}
        data-testid="flywheel-needs-you-indicator"
        onClick={() => setOpen((value) => !value)}
        className={`chrome-control inline-flex h-7 items-center gap-[7px] whitespace-nowrap rounded-md border px-2.5 text-[12.5px] text-foreground transition-colors hover:bg-accent ${tone}`}
      >
        <span
          data-testid="needs-you-dot"
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${alert ? 'bg-state-needs-you' : 'bg-state-waiting'}`}
        />
        <span className="max-sm:hidden">Needs you{reading && lastCount === null ? <span className="invisible"> · </span> : ' · '}</span>
        <span data-testid="needs-you-count" className={`inline-block min-w-[1ch] text-center tabular-nums ${reading ? 'text-muted-foreground' : ''}`}>
          {reading ? lastCount : shown}
        </span>
      </button>
      {open && (
        <MenuSurface
          aria-label="Needs you"
          data-testid="needs-you-menu"
          onClose={() => setOpen(false)}
          returnFocusRef={triggerRef}
          className="absolute right-0 top-full z-50 mt-1.5 w-[380px]"
        >
          <div className="eyebrow px-2 pb-1 pt-1.5">Needs you · all projects</div>
          {gapLine && (
            <div className="px-3 py-1.5 text-xs text-muted-foreground" data-testid="needs-you-pending"><GapLine gaps={gaps} itemRole="menuitem" onOpen={() => setOpen(false)} /></div>
          )}
          {count === 0 ? (
            <div className="px-3 py-1.5 text-xs text-muted-foreground">{gapLine ? 'Nothing known needs you right now.' : 'Nothing needs you right now.'}</div>
          ) : (
            groups.map((group) => (
              <div key={group.name} role="group" aria-label={group.name} data-testid="needs-you-group">
                <div className="px-3 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">{group.name}</div>
                {group.items.map((item) => (
                  <Fragment key={item.key}>
                  <MenuItemButton
                    data-testid="needs-you-row"
                    onClick={() => {
                      setOpen(false);
                      item.open();
                    }}
                  >
                    <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-state-needs-you" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate font-medium">{item.title}</span>
                      </span>
                      <NeedsYouRowSubline item={item} />
                    </span>
                  </MenuItemButton>
                  {hasRowActions(item) && (
                    <div className="flex flex-wrap gap-1.5 pb-1.5 pl-[26px] pr-3 empty:hidden" data-testid="needs-you-row-actions">
                      <NeedsYouRowActions item={item} role="menuitem" onLeave={() => setOpen(false)} />
                    </div>
                  )}
                  </Fragment>
                ))}
              </div>
            ))
          )}
          <MenuSeparator />
          <MenuItemButton
            onClick={() => {
              setOpen(false);
              openActivityFeed();
            }}
          >
            Open Activity
          </MenuItemButton>
        </MenuSurface>
      )}
    </div>
  );
}
