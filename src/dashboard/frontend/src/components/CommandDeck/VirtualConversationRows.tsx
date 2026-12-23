/**
 * PAN-6446: ConversationList's flat rows (section headers, project-group
 * headers, conversation rows) rendered through useVirtualList.
 *
 * Conversations scrolls independently of Issues and Workspaces. Measure
 * offsets from the list's top because its header and controls share the pane.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { findScrollParent, useVirtualList } from '../../lib/useVirtualList';
import threadStyles from './styles/conversation-thread.module.css';

export interface ConversationFlatRow {
  key: string;
  node: ReactNode;
  estimate: number;
  conversationName?: string;
}

export function VirtualConversationRows({ rows, className, pendingFocus, onFocusHandled }: {
  rows: ConversationFlatRow[];
  className: string;
  pendingFocus: string | null;
  onFocusHandled: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const scrolledTo = useRef<string | null>(null);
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
    }
    const target = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-conversation-name="${CSS.escape(pendingFocus)}"]`,
    );
    if (target) {
      target.focus({ preventScroll: true });
      onFocusHandled();
    }
  });
  return (
    // PAN-7110: the rows element is the tree, and the container the width steps query (D-19).
    <div
      ref={listRef}
      className={`${className} ${threadStyles.rowsContainer}`}
      data-component="conversation-list-rows"
      role="tree"
      aria-label="Conversations"
      aria-multiselectable="true"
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
