import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Network } from 'lucide-react';
import { DagRenderer, layoutDag, STATUS_LABEL } from '../DagRenderer.tsx';
import { layoutDagRows } from '../dagRows.ts';
import { Data, Fold } from './Details.jsx';
import { fitRows, fitScale, SUBTITLE } from './mapView.js';

// Room in the map's box for its border and a scrollbar.
const EDGE = 18;
// The width of the map from top to bottom before its box is measured.
const UNMEASURED_WIDTH = 960;
const MARK = { done: ' ✓', 'in-progress': ' ●' };

/** The items of each step, first step on top: the levels of the map from top to bottom. */
function levelsOf(positioned) {
  const levels = [];
  for (const { id, rank } of positioned) (levels[rank] ??= { ids: [] }).ids.push(id);
  return levels.filter(Boolean);
}

/** The map from top to bottom (`rows` of the shared renderer). It wraps to `width`, so it never scrolls sideways. */
function RowsMap({ dag, blocks, levels, width, current, onOpen }) {
  const [pointed, point] = useState(null);
  const shown = pointed ?? current;
  const near = new Set(
    blocks.filter((e) => e.from === shown || e.to === shown).flatMap((e) => [e.from, e.to]),
  );
  const byId = new Map(dag.map((node) => [node.id, node]));
  return (
    <DagRenderer
      nodes={dag}
      edges={blocks}
      rows={{
        levels,
        width,
        label: 'Plan map: each box is one task; arrows mean the earlier task must finish first',
        activeId: shown,
        renderBox: (id) => {
          const { title, status } = byId.get(id);
          const state = STATUS_LABEL[status];
          return (
            <button
              className={'node ' + status + (id === shown ? ' focus' : near.has(id) ? ' near' : '')}
              data-node-id={id}
              title={title + ' — ' + state}
              onClick={() => onOpen(id)}
              onMouseEnter={() => point(id)}
              onMouseLeave={() => point(null)}
              onFocus={() => point(id)}
              onBlur={() => point(null)}
            >
              <strong>
                {title}
                {MARK[status]}
              </strong>
              <span>
                {!id.startsWith('@') && id + ' · '}
                {state}
              </span>
            </button>
          );
        },
      }}
    />
  );
}

/** The map page: the work items and the `blocks` links between them, then every relationship as a list. */
export function DependencyMap({ items, edges, current, zoom, direction, onOpen, stateOf, pen, target }) {
  const root = useRef(null),
    graph = useRef(null);
  const [box, measure] = useState({ width: 0, height: 0 });
  const down = direction === 'down';
  const dag = items.map((v, i) => ({
    id: v.id ?? '@' + i,
    title: v.title,
    // Only an id that fits its box, which has a fixed width from left to right.
    assignee: v.id && v.id.length <= 13 ? v.id : undefined,
    status: { completed: 'done', running: 'in-progress', blocked: 'blocked' }[stateOf(v)] || 'waiting',
  }));
  const blocks = edges.filter(
    (e) => e.type === 'blocks' && dag.some((n) => n.id === e.to) && dag.some((n) => n.id === e.from),
  );
  const layout = layoutDag(dag, blocks);
  const levels = levelsOf(layout.positioned);
  const measured = box.width > 0 && box.height > 0;
  const fit = () => {
    if (!measured) return 1;
    if (!down) return fitScale(layout, box);
    const widest = Math.max(1, ...levels.map((level) => level.ids.length));
    return fitRows((width) => layoutDagRows(levels, blocks, width).height, widest, box);
  };
  const scale = zoom === 'fit' ? fit() : zoom;
  const rowsWidth = Math.floor((measured ? box.width : UNMEASURED_WIDTH) / scale);
  useLayoutEffect(() => {
    const el = graph.current;
    // The outer size does not depend on the content, so a scrollbar never starts a resize loop.
    const read = () => measure({ width: el.offsetWidth - EDGE, height: el.offsetHeight - EDGE });
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (down) return;
    const nodes = Array.from(root.current.querySelectorAll('[data-node-id]'));
    const paths = Array.from(root.current.querySelectorAll('.diagram .stroke-muted-foreground path'));
    const deps = edges.filter(
      (e) => e.type === 'blocks' && items.some((x) => x.id === e.from) && items.some((x) => x.id === e.to),
    );
    const highlight = (id) => {
      let nbr = new Set();
      paths.forEach((el, i) => {
        const edge = deps[i];
        if (!edge) return;
        const hit = edge.from === id || edge.to === id;
        el.classList.toggle('lit', hit);
        if (hit) {
          nbr.add(edge.to);
          nbr.add(edge.from);
        }
      });
      for (const el of nodes) {
        el.classList.toggle('focus', el.dataset.nodeId === id);
        el.classList.toggle('near', nbr.has(el.dataset.nodeId));
      }
    };
    for (const el of nodes) {
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', el.querySelector('title')?.textContent || el.dataset.nodeId);
      el.onmouseenter = el.onfocus = () => highlight(el.dataset.nodeId);
      el.onmouseleave = el.onblur = () => highlight(current);
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }
      };
    }
    highlight(current);
  }, [items, edges, current, scale, down]);
  useEffect(() => {
    const container = graph.current;
    const nodes = Array.from(container.querySelectorAll('[data-node-id]'));
    const focus = nodes.find((el) => el.dataset.nodeId === current) || nodes[0];
    if (!focus) return;
    const rect = focus.getBoundingClientRect(),
      view = container.getBoundingClientRect();
    container.scrollBy(
      rect.x - view.x + rect.width / 2 - view.width / 2,
      rect.y - view.y + rect.height / 2 - view.height / 2,
    );
  }, [items, edges, current, scale, rowsWidth, down]);
  return (
    <div className="mapwrap" ref={root}>
      <h1>Dependency map</h1>
      <p>
        {items.length} work items · {blocks.length} blocking relationships. Select a node to open its work item.
      </p>
      <div className="graph" ref={graph}>
        {down ? (
          <div className="diagram" style={{ width: rowsWidth, zoom: scale }}>
            <RowsMap
              dag={dag}
              blocks={blocks}
              levels={levels}
              width={rowsWidth}
              current={current}
              onOpen={onOpen}
            />
          </div>
        ) : (
          <div className="diagram" style={{ width: layout.width * scale }}>
            <DagRenderer
              nodes={dag}
              edges={blocks}
              showLegend={false}
              subtitleSize={SUBTITLE}
              onNodeClick={onOpen}
            />
          </div>
        )}
      </div>
      <Fold
        title="Relationships"
        icon={Network}
        n={edges.length}
        action={pen('relationships', [[['plan', 'edges']]], 'Manage relationships')}
      >
        {edges.map((e, i) => (
          <div key={i} className="context">
            <button onClick={() => target(e.from)}>{e.from}</button>
            {e.type}
            <button onClick={() => target(e.to)}>{e.to}</button>
            {Object.keys(e).length > 3 && (
              <details>
                <summary>Details</summary>
                <Data v={e} />
              </details>
            )}
            {pen('edge ' + (i + 1), [[['plan', 'edges', String(i)]]])}
          </div>
        ))}
      </Fold>
    </div>
  );
}
