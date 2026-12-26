/**
 * PAN-6396: the wrapped top-to-bottom layout of the shared DAG renderer.
 *
 * It takes levels of node ids (first level on top) and a width in pixels, and
 * always fits that width: a level with more boxes than fit continues on the
 * next row. A line that passes a row gets a narrow lane of its own in that
 * row, so no line crosses a box. Levels can share a named group (a band or a
 * frame), which spans the full width around their rows. An edge may name a
 * group as its `from` or `to`: one line at the frame, not one per box inside.
 *
 * Pure and deterministic: no DOM, no randomness.
 */

export interface DagLevel {
  ids: readonly string[];
  /** Consecutive levels with the same group sit in one band or frame. */
  group?: string;
  /** Keep the given order instead of sorting the boxes toward their lines. */
  pinned?: boolean;
}

export interface DagRowsEdge { from: string; to: string; /** Not confirmed: drawn dashed. */ soft?: boolean }
export interface DagBox { id: string; x: number; y: number; width: number; height: number }
export interface DagLine<E extends DagRowsEdge> { edge: E; d: string; /** The middle of the last stretch: where a label fits. */ labelX: number; labelY: number }
export interface DagGroupBox { group: string; y: number; height: number }

export interface DagRowsLayout<E extends DagRowsEdge> {
  boxes: DagBox[];
  lines: Array<DagLine<E>>;
  groups: DagGroupBox[];
  height: number;
}

export const ROW_BOX_HEIGHT = 48;
/** Room above the first row of a group for its label. */
export const GROUP_LABEL_HEIGHT = 30;
const MIN_BOX_WIDTH = 244;
const MAX_BOX_WIDTH = 400;
const SIDE = 12;
const GAP = 14;
const LANE = 8;
/** The most of a row that passing lines may take. */
const LANE_SHARE = 0.4;
const ROW_GAP = 36;
/** Rows of one level inside a group sit closer, unless a line passes between them. */
const WRAP_GAP = 12;
const PASSED_WRAP_GAP = 28;
const GROUP_PAD = 12;
const TOP = 6;

/** How many boxes fit side by side in `width`. */
export function boxesPerRow(width: number): number {
  return Math.max(1, Math.floor((width - 2 * SIDE + GAP) / (MIN_BOX_WIDTH + GAP)));
}

interface Item { id: string | null; edge: number; x: number; w: number }
interface Row { items: Item[]; level: number; group?: string; pinned: boolean; y: number }

const middle = (item: Item) => item.x + item.w / 2;
const r1 = (value: number) => Math.round(value * 10) / 10;

export function layoutDagRows<E extends DagRowsEdge>(levels: readonly DagLevel[], edges: readonly E[], width: number): DagRowsLayout<E> {
  const perRow = boxesPerRow(width);
  const rows: Row[] = [];
  const boxOf = new Map<string, Item>();
  levels.forEach((level, index) => {
    const ids = level.ids.filter((id) => !boxOf.has(id));
    for (let at = 0; at < ids.length; at += perRow) {
      const items = ids.slice(at, at + perRow).map((id): Item => ({ id, edge: -1, x: 0, w: 0 }));
      items.forEach((item) => boxOf.set(item.id!, item));
      rows.push({ items, level: index, group: level.group, pinned: level.pinned === true, y: 0 });
    }
  });
  const rowOf = new Map<string, number>();
  rows.forEach((row, index) => row.items.forEach((item) => rowOf.set(item.id!, index)));

  // Every line, with one lane item in each row it passes.
  const chains: Array<{ edge: E; items: Item[] }> = [];
  const groupRow = (group: string) => { const at = rows.findIndex((row) => row.group === group); return at < 0 ? undefined : at; };
  const lastGroupRow = (group: string) => { const at = rows.map((row) => row.group).lastIndexOf(group); return at < 0 ? undefined : at; };
  for (const edge of edges) {
    const from = rowOf.get(edge.from) ?? lastGroupRow(edge.from);
    const to = rowOf.get(edge.to) ?? groupRow(edge.to);
    if (from === undefined || to === undefined || from >= to) continue;
    const lanes: Item[] = [];
    for (let at = from + 1; at < to; at += 1) {
      const lane: Item = { id: null, edge: chains.length, x: 0, w: LANE };
      rows[at]!.items.push(lane);
      lanes.push(lane);
    }
    chains.push({ edge, items: [boxOf.get(edge.from) ?? { id: null, edge: -1, x: SIDE, w: width - 2 * SIDE }, ...lanes, ...(boxOf.has(edge.to) ? [boxOf.get(edge.to)!] : [])] });
  }
  const above = new Map<Item, Item[]>();
  const below = new Map<Item, Item[]>();
  for (const { items } of chains) {
    items.forEach((item, at) => {
      if (at > 0) above.set(item, [...(above.get(item) ?? []), items[at - 1]!]);
      if (at < items.length - 1) below.set(item, [...(below.get(item) ?? []), items[at + 1]!]);
    });
  }

  const place = (row: Row) => {
    const boxes = row.items.filter((item) => item.id !== null).length;
    const lanes = row.items.length - boxes;
    const room = width - 2 * SIDE;
    // Many passing lines move closer together, so the boxes keep most of the row.
    const pitch = lanes === 0 ? 0 : Math.min(LANE + GAP, (room * LANE_SHARE) / lanes);
    const laneWidth = Math.min(LANE, pitch / 2);
    const boxWidth = Math.min(MAX_BOX_WIDTH, (room - lanes * pitch - GAP * Math.max(0, boxes - 1)) / Math.max(1, boxes));
    let x = (width - (boxWidth * boxes + GAP * Math.max(0, boxes - 1) + lanes * pitch)) / 2;
    row.items.forEach((item, at) => {
      const box = item.id !== null;
      item.w = box ? boxWidth : laneWidth;
      // A lane sits in the middle of its share; two boxes side by side get the full gap.
      item.x = box ? x : x + (pitch - laneWidth) / 2;
      x += box ? boxWidth + (row.items[at + 1]?.id != null ? GAP : 0) : pitch;
    });
  };
  rows.forEach(place);
  // Sort each row toward its lines, sweeping down and up.
  for (let sweep = 0; sweep < 8; sweep += 1) {
    const down = sweep % 2 === 0;
    const neighbours = down ? above : below;
    for (const row of down ? rows : [...rows].reverse()) {
      const center = new Map(row.items.map((item) => {
        const near = neighbours.get(item) ?? [];
        return [item, near.length ? near.reduce((sum, other) => sum + middle(other), 0) / near.length : middle(item)] as const;
      }));
      const by = (a: Item, b: Item) => center.get(a)! - center.get(b)!;
      if (row.pinned) {
        const lanes = row.items.filter((item) => item.id === null).sort(by);
        const left = lanes.filter((item) => center.get(item)! < width / 2);
        row.items = [...left, ...row.items.filter((item) => item.id !== null), ...lanes.filter((item) => !left.includes(item))];
      } else {
        row.items.sort(by);
      }
      place(row);
    }
  }

  let y = TOP;
  const groups: DagGroupBox[] = [];
  let open: { group: string; y: number } | null = null;
  const close = () => {
    if (!open) return;
    y += GROUP_PAD;
    groups.push({ group: open.group, y: open.y, height: y - open.y });
    open = null;
  };
  rows.forEach((row, index) => {
    const before = rows[index - 1];
    if (open && (open as { group: string }).group !== row.group) close();
    if (before) {
      const wraps = before.level === row.level && row.group !== undefined;
      y += !wraps ? ROW_GAP : row.items.some((item) => item.id === null) ? PASSED_WRAP_GAP : WRAP_GAP;
    }
    if (row.group !== undefined && !open) {
      open = { group: row.group, y };
      y += GROUP_LABEL_HEIGHT;
    }
    row.y = y;
    y += ROW_BOX_HEIGHT;
  });
  close();

  // Lines leave and enter a box spread over its middle, in the order of where they go.
  const port = (box: Item, mine: number, all: number[], other: (chain: number) => number, center: number) => {
    const sorted = [...all].sort((a, b) => other(a) - other(b));
    const spread = Math.min(0.5, 0.14 * sorted.length);
    const share = sorted.length > 1 ? (sorted.indexOf(mine) / (sorted.length - 1) - 0.5) * spread : 0;
    return box.x + box.w * (center + share);
  };
  const itemRow = new Map<Item, Row>();
  rows.forEach((row) => row.items.forEach((item) => itemRow.set(item, row)));
  const out = new Map<Item, number[]>();
  const into = new Map<Item, number[]>();
  chains.forEach(({ edge, items }, index) => {
    const first = items[0]!;
    const last = boxOf.get(edge.to);
    out.set(first, [...(out.get(first) ?? []), index]);
    if (!last) return;
    into.set(last, [...(into.get(last) ?? []), index]);
  });
  const lines = chains.map(({ edge, items }, index): DagLine<E> => {
    const first = items[0]!;
    const last = boxOf.get(edge.to);
    let x = port(first, index, out.get(first)!, (chain) => middle(chains[chain]!.items[1] ?? first), 0.5);
    const source = itemRow.get(first);
    const frame = groups.find((group) => group.group === edge.from);
    let at = source ? source.y + ROW_BOX_HEIGHT : frame!.y + frame!.height;
    let d = `M${r1(x)},${r1(at)}`;
    const curve = (toX: number, toY: number) => {
      const half = r1((at + toY) / 2);
      d += `C${r1(x)},${half} ${r1(toX)},${half} ${r1(toX)},${r1(toY)}`;
      x = toX;
      at = toY;
    };
    for (const lane of last ? items.slice(1, -1) : items.slice(1)) {
      const laneY = itemRow.get(lane)!.y;
      curve(middle(lane), laneY - 2);
      at = laneY + ROW_BOX_HEIGHT + 2;
      d += `L${r1(x)},${r1(at)}`;
    }
    if (!last) {
      const top = groups.find((group) => group.group === edge.to)!.y;
      const middleY = r1((at + top) / 2);
      d += `L${r1(x)},${r1(top - 3)}`;
      return { edge, d, labelX: r1(x), labelY: middleY };
    }
    const lastRow = itemRow.get(last)!;
    // In a pinned group the label sits at the left, so lines arrive right of the middle.
    const center = lastRow.pinned && lastRow.group !== undefined ? 0.74 : 0.5;
    const endX = port(last, index, into.get(last)!, (chain) => { const chainItems = chains[chain]!.items; return middle(chainItems[chainItems.length - 2]!); }, center);
    const startX = x;
    const startY = at;
    curve(endX, lastRow.y - 3);
    return { edge, d, labelX: r1((startX + endX) / 2), labelY: r1((startY + lastRow.y) / 2) };
  });

  const boxes = rows.flatMap((row) => row.items.filter((item) => item.id !== null)
    .map((item): DagBox => ({ id: item.id!, x: r1(item.x), y: row.y, width: r1(item.w), height: ROW_BOX_HEIGHT })));
  return { boxes, lines, groups, height: rows.length === 0 ? 0 : y + 8 };
}
