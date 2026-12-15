/**
 * PAN-6446: ConversationList's flat rows (section headers, project-group
 * headers, conversation rows) rendered through useVirtualList.
 *
 * The list grows with its content and scrolls inside an ancestor it shares
 * with the Conversations pane's own header and scope controls (PAN-6600
 * gave Conversations its own scroller, separate from Issues and
 * Workspaces), so it virtualizes against that ancestor and measures offsets
 * from its own top.
 */
import { useRef, type ReactNode } from 'react';
import { findScrollParent, useVirtualList } from '../../lib/useVirtualList';

export interface ConversationFlatRow {
  key: string;
  node: ReactNode;
  estimate: number;
}

export function VirtualConversationRows({ rows, className }: { rows: ConversationFlatRow[]; className: string }) {
  const listRef = useRef<HTMLDivElement>(null);
  const list = useVirtualList({
    count: rows.length,
    getScrollElement: () => findScrollParent(listRef.current),
    getListElement: () => listRef.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: (index) => rows[index]!.estimate,
    overscan: 8,
  });
  return (
    <div ref={listRef} className={className} data-component="conversation-list-rows">
      <div className="relative w-full" style={{ height: list.totalSize }}>
        {list.virtualItems.map((item) => (
          <div
            key={item.key}
            ref={list.measureElement}
            data-index={item.index}
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
          >
            {rows[item.index]!.node}
          </div>
        ))}
      </div>
    </div>
  );
}
