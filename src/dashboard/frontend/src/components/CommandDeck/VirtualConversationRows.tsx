/**
 * PAN-6446: ConversationList's flat rows (section headers, project-group
 * headers, conversation rows) rendered through useVirtualList.
 *
 * On the workspace page the list's header and controls share its scroller, so
 * offsets are measured from the list's top. In the left column the rows fill
 * their own scroller (PAN-7480).
 */
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { findScrollParent, useVirtualList } from '../../lib/useVirtualList';
import threadStyles from './styles/conversation-thread.module.css';

export interface ConversationFlatRow {
  key: string;
  node: ReactNode;
  estimate: number;
  conversationName?: string;
  /** The root of the row's thread; none on a header. */
  rootId?: number;
  /** PAN-7110 WI-10: a tree row the arrow keys move over. Section and project headers have none. */
  nav?: { level: number; expanded: boolean | null; toggle: () => void };
}

/**
 * PAN-7110 WI-10 (FR-9, D-14): the flat index the key moves focus to, or null.
 * Down/Up: next and previous tree row. Home/End: first and last. Right opens
 * a closed row, or on an open row goes to the next row when it is deeper.
 * Left closes an open row, or goes to the nearest earlier row that is higher.
 */
export function treeKeyTarget(rows: readonly ConversationFlatRow[], from: number, key: string): number | 'toggled' | null {
  const navigable = (index: number) => rows[index]?.nav !== undefined;
  const current = rows[from]?.nav;
  if (!current) return null;
  const step = (direction: 1 | -1, start = from) => {
    for (let i = start + direction; i >= 0 && i < rows.length; i += direction) if (navigable(i)) return i;
    return null;
  };
  switch (key) {
    case 'ArrowDown': return step(1);
    case 'ArrowUp': return step(-1);
    case 'Home': return navigable(0) ? 0 : step(1, -1);
    case 'End': return navigable(rows.length - 1) ? rows.length - 1 : step(-1, rows.length);
    case 'ArrowRight': {
      if (current.expanded === false) { current.toggle(); return 'toggled'; }
      if (current.expanded !== true) return null;
      const next = step(1);
      return next !== null && rows[next]!.nav!.level > current.level ? next : null;
    }
    case 'ArrowLeft': {
      if (current.expanded === true) { current.toggle(); return 'toggled'; }
      for (let i = from - 1; i >= 0; i--) if (rows[i]?.nav && rows[i]!.nav!.level < current.level) return i;
      return null;
    }
    default: return null;
  }
}

/**
 * PAN-7430: the flat index Page Down (1) or Page Up (-1) moves focus to, or null. A page is the scroller's
 * height less the focused row, counted in estimates; the target is the last tree row within it, else the first
 * one after it (a row taller than the page).
 */
export function pageKeyTarget(rows: readonly ConversationFlatRow[], from: number, direction: 1 | -1, height: number): number | null {
  const current = rows[from];
  if (!current) return null;
  let room = height - current.estimate;
  let target: number | null = null;
  for (let i = from + direction; i >= 0 && i < rows.length; i += direction) {
    room -= rows[i]!.estimate;
    if (room < 0 && target !== null) break;
    if (rows[i]!.nav) {
      target = i;
      if (room < 0) break;
    }
  }
  return target;
}

const SETTLE_FRAMES = 20;
/** The jump each scroller follows. A new one ends the one before it: two would pull the list both ways. */
const currentJump = new WeakMap<HTMLElement, AbortController>();

/**
 * Keeps the row a jump went to in view. The virtualizer's jump ends at the estimated heights; the rows it
 * mounts there are measured after that, and as they grow they push the row out of view (PAN-7480). Ends when
 * three frames changed nothing, or when the operator scrolls.
 */
function keepRowInView(list: HTMLElement | null, index: number): void {
  const scroller = findScrollParent(list);
  if (!list || !scroller) return;
  let frames = SETTLE_FRAMES;
  let still = 0;
  currentJump.get(scroller)?.abort();
  const jump = new AbortController();
  currentJump.set(scroller, jump);
  for (const type of ['wheel', 'pointerdown', 'touchmove']) {
    scroller.addEventListener(type, () => jump.abort(), { passive: true, signal: jump.signal });
  }
  const step = () => {
    if (jump.signal.aborted) return;
    const before = scroller.scrollTop;
    const row = list.querySelector(`[data-index="${index}"]`);
    row?.scrollIntoView({ block: 'nearest' });
    still = row && scroller.scrollTop === before ? still + 1 : 0;
    frames -= 1;
    if (still < 3 && frames > 0) requestAnimationFrame(step);
    else jump.abort();
  };
  requestAnimationFrame(step);
}

export function VirtualConversationRows({ rows, className, picking = false, pendingFocus, onFocusHandled, onMouseOverRoot }: {
  rows: ConversationFlatRow[];
  className: string;
  /** PAN-7110 WI-11: a selection exists, so every row takes the picking padding. */
  picking?: boolean;
  pendingFocus: string | null;
  onFocusHandled: () => void;
  /** PAN-7712: the thread under the mouse, or null. A finger does not rest on a row, so touch is not reported. */
  onMouseOverRoot: (rootId: number | null) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const scrolledTo = useRef<string | null>(null);
  // PAN-7110 WI-10: the row the arrow keys moved to, focused once it is mounted.
  // A ref, so the layout effect never sets state; the tick asks for one render.
  const navKey = useRef<string | null>(null);
  const [, setNavTick] = useState(0);
  const list = useVirtualList({
    count: rows.length,
    getScrollElement: () => findScrollParent(listRef.current),
    getListElement: () => listRef.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: (index) => rows[index]!.estimate,
    overscan: 8,
  });
  // A detach can move the target beyond overscan. Scroll the refreshed flat
  // index first, then complete the request when that row has mounted.
  useLayoutEffect(() => {
    if (!pendingFocus) { scrolledTo.current = null; return; }
    const active = document.activeElement;
    if (active && active !== document.body
      && active.closest('[data-conversation-name]')?.getAttribute('data-conversation-name') !== pendingFocus) {
      onFocusHandled(); return;
    }
    const index = rows.findIndex(row => row.conversationName === pendingFocus);
    if (index < 0) { onFocusHandled(); return; }
    const request = `${pendingFocus}:${index}`;
    if (scrolledTo.current !== request) {
      scrolledTo.current = request;
      list.scrollToIndex(index, { align: 'auto' });
      keepRowInView(listRef.current, index);
    }
    const target = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-conversation-name="${CSS.escape(pendingFocus)}"]`,
    );
    if (target) {
      target.focus({ preventScroll: true });
      onFocusHandled();
    }
  });
  useLayoutEffect(() => {
    if (!navKey.current) return;
    const index = rows.findIndex((row) => row.key === navKey.current);
    if (index < 0) { navKey.current = null; return; }
    // Not mounted yet: the scroll that brings it in renders again.
    const target = listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"] [role="treeitem"]`);
    if (target) {
      target.focus({ preventScroll: true });
      navKey.current = null;
    }
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const page = event.key === 'PageDown' ? 1 : event.key === 'PageUp' ? -1 : null;
    // Only a row itself: the rename input and inner buttons keep their keys. Not the page keys, which only a
    // text field keeps: the browser would scroll the focused element out of the virtual list (PAN-7430).
    if (page ? target.matches('input, textarea, select') : target.getAttribute('role') !== 'treeitem') return;
    const wrapper = target.closest<HTMLElement>('[data-index]');
    const from = wrapper ? Number(wrapper.dataset.index) : -1;
    const to = page
      ? pageKeyTarget(rows, from, page, findScrollParent(listRef.current)?.clientHeight ?? 0)
      : treeKeyTarget(rows, from, event.key);
    if (to === null) return;
    event.preventDefault();
    if (to === 'toggled') return;
    list.scrollToIndex(to, { align: 'auto' });
    keepRowInView(listRef.current, to);
    navKey.current = rows[to]!.key;
    setNavTick((tick) => tick + 1);
  };
  const onPointerOver = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    // A row's menu is drawn outside the list, but its events come here too. The mouse is still at that row.
    if (event.pointerType !== 'mouse' || !event.currentTarget.contains(target)) return;
    const index = target.closest<HTMLElement>('[data-index]')?.dataset.index;
    onMouseOverRoot(index === undefined ? null : rows[Number(index)]?.rootId ?? null);
  };
  return (
    // PAN-7110: the rows element is the tree, and the container the width steps query (D-19).
    <div
      ref={listRef}
      className={`${className} ${threadStyles.rowsContainer} ${picking ? threadStyles.pickingList : ''}`}
      data-component="conversation-list-rows"
      role="tree"
      aria-label="Conversations"
      aria-multiselectable="true"
      onKeyDown={onKeyDown}
      onPointerOver={onPointerOver}
      onPointerLeave={() => onMouseOverRoot(null)}
    >
      <div className="relative w-full" role="presentation" style={{ height: list.totalSize }}>
        {list.virtualItems.map((item) => (
          <div
            key={item.key}
            ref={list.measureElement}
            data-index={item.index}
            role="presentation"
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
          >
            {rows[item.index]!.node}
          </div>
        ))}
      </div>
    </div>
  );
}
