import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Network } from 'lucide-react';
import { DagRenderer, layoutDag } from '../DagRenderer.tsx';
import { Data, Fold } from './Details.jsx';
import { fitScale, SUBTITLE } from './mapView.js';

// Room in the map's box for its border and a scrollbar.
const EDGE = 18;

/** The map page: the work items and the `blocks` links between them, then every relationship as a list. */
export function DependencyMap({ items, edges, current, zoom, direction, onOpen, stateOf, pen, target }) {
  const root = useRef(null),
    graph = useRef(null);
  const [box, measure] = useState({ width: 0, height: 0 });
  const dag = items.map((v, i) => ({
    id: v.id ?? '@' + i,
    title: v.title,
    // A longer id would run into the next box, which is 26 px away in a rank from top to bottom.
    assignee: v.id && v.id.length <= 13 ? v.id : undefined,
    status: { completed: 'done', running: 'in-progress', blocked: 'blocked' }[stateOf(v)] || 'waiting',
  }));
  const blocks = edges.filter(
    (e) => e.type === 'blocks' && dag.some((n) => n.id === e.to) && dag.some((n) => n.id === e.from),
  );
  const layout = layoutDag(dag, blocks, direction);
  const measured = box.width > 0 && box.height > 0;
  const scale = zoom !== 'fit' ? zoom : measured ? fitScale(layout, box) : 1;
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
    const focus = nodes.find((el) => el.dataset.nodeId === current) || nodes[0];
    if (focus) {
      const container = focus.closest('.graph');
      const rect = focus.getBoundingClientRect(),
        box = container.getBoundingClientRect();
      container.scrollBy(
        rect.x - box.x + rect.width / 2 - box.width / 2,
        rect.y - box.y + rect.height / 2 - box.height / 2,
      );
    }
  }, [items, edges, current, scale, direction]);
  return (
    <div className="mapwrap" ref={root}>
      <h1>Dependency map</h1>
      <p>
        {items.length} work items · {blocks.length} blocking relationships. Select a node to open its work item.
      </p>
      <div className="graph" ref={graph}>
        <div className="diagram" style={{ width: layout.width * scale }}>
          <DagRenderer
            nodes={dag}
            edges={blocks}
            showLegend={false}
            direction={direction}
            subtitleSize={SUBTITLE}
            onNodeClick={onOpen}
          />
        </div>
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
