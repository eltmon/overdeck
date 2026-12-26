/**
 * PAN-6396: the wrapped top-to-bottom view of `DagRenderer` (its `rows` prop).
 * Boxes are the caller's HTML at real pixel size, so text never scales; the
 * lines are one SVG behind them. `dagRows.ts` places everything.
 *
 * The plan viewer draws this in a shadow root, which the module CSS does not
 * reach. Its own rules use `data-component` and `data-tone` (PAN-7200).
 */
import { useId, useState, type ReactNode } from 'react';
import { layoutDagRows, type DagLevel, type DagRowsEdge } from './dagRows';
import styles from './dagRowsMap.module.css';

export interface DagRowsView {
  levels: readonly DagLevel[];
  /** The width to fit, in pixels. */
  width: number;
  label: string;
  /** The box content; `renderBox` returns the whole focusable element, sized to fill its place. */
  renderBox: (id: string) => ReactNode;
  /** A group's label, and whether it is a filled band or an outlined frame. */
  groupOf?: (group: string) => { kind: 'band' | 'frame'; label: ReactNode };
  /** Lines from and to this box are drawn strong. */
  activeId?: string | null;
  /** What sits on the middle of an unconfirmed line. */
  renderSoftLabel?: (edge: DagRowsEdge) => ReactNode;
}

export function DagRowsMap({ edges, view }: { edges: readonly DagRowsEdge[]; view: DagRowsView }) {
  const { levels, width, label, renderBox, groupOf, activeId = null, renderSoftLabel } = view;
  const [hovered, setHovered] = useState<string | null>(null);
  const markerId = useId();
  if (width <= 0) return null;
  const layout = layoutDagRows(levels, edges, width);
  const shown = hovered ?? activeId;
  const touches = (edge: DagRowsEdge) => edge.from === shown || edge.to === shown;
  return (
    <div className={styles.map} role="group" aria-label={label} style={{ height: layout.height, width }} data-component="dag-rows">
      {layout.groups.map((group) => {
        const kind = groupOf?.(group.group).kind ?? 'frame';
        return <div key={group.group} className={kind === 'band' ? styles.band : styles.frame} style={{ top: group.y, height: group.height }} />;
      })}
      <svg width={width} height={layout.height} aria-hidden="true" data-dimmed={hovered !== null && layout.lines.some((line) => touches(line.edge)) ? '' : undefined}>
        <defs>
          {(['quiet', 'strong'] as const).map((tone) => (
            <marker key={tone} id={`${markerId}-${tone}`} viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path className={styles[tone]} data-tone={tone} d="M1 1 6 4 1 7" />
            </marker>
          ))}
        </defs>
        {layout.lines.map(({ edge, d }) => {
          const tone = touches(edge) ? 'strong' : 'quiet';
          return (
            <path
              key={`${edge.from}->${edge.to}`}
              d={d}
              className={styles[tone]}
              data-tone={tone}
              strokeDasharray={edge.soft ? '4 4' : undefined}
              markerEnd={`url(#${markerId}-${tone})`}
              data-edge={`${edge.from}->${edge.to}`}
              data-soft={edge.soft ? '' : undefined}
            />
          );
        })}
      </svg>
      {layout.groups.map((group) => {
        const info = groupOf?.(group.group);
        return info ? <span key={group.group} className={`${styles.label} ${info.kind === 'band' ? styles.onBand : ''}`} style={{ top: group.y + 6 }}>{info.label}</span> : null;
      })}
      {layout.boxes.map((box) => (
        <div
          key={box.id}
          className={styles.place}
          style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
          onMouseEnter={() => setHovered(box.id)}
          onMouseLeave={() => setHovered(null)}
        >
          {renderBox(box.id)}
        </div>
      ))}
      {renderSoftLabel && layout.lines.filter((line) => line.edge.soft).map((line) => (
        <div key={`${line.edge.from}->${line.edge.to}`} className={styles.softLabel} style={{ left: Math.min(width - 30, Math.max(30, line.labelX)), top: line.labelY }}>
          {renderSoftLabel(line.edge)}
        </div>
      ))}
    </div>
  );
}
