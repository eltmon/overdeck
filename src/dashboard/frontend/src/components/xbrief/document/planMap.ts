/** How a plan item looks on the dependency map (PAN-7198). Shared by the document viewer and the Tasks tab's map. */
import type { DagNode } from '../DagRenderer';

interface MapItem {
  items?: Array<{ metadata?: { kind?: unknown } }>;
  subItems?: Array<{ metadata?: { kind?: unknown } }>;
  metadata?: { model?: string; difficulty?: string; kind?: string; [key: string]: unknown };
}

export function mapStatusOf(status: string): DagNode['status'] {
  switch (status) {
    case 'completed':
      return 'done';
    case 'in_progress':
    case 'running':
      return 'in-progress';
    case 'blocked':
    case 'failed':
      return 'blocked';
    default:
      return 'waiting';
  }
}

/** Who does it, or how hard or what it is, and how many criteria check it. */
export function assigneeOf(item: MapItem): string | undefined {
  const { model, difficulty, kind } = item.metadata ?? {};
  const count = (item.items ?? item.subItems ?? []).filter((sub) => sub.metadata?.kind === 'acceptance_criterion').length;
  const checks = count > 0 ? `${count} check${count === 1 ? '' : 's'}` : undefined;
  return [model ?? difficulty ?? kind, checks].filter(Boolean).join(' · ') || undefined;
}

/** What fits on a box's second line. */
const LINE_LENGTH = 33;

/** A box's second line: the ID, then `assigneeOf`. For the map from top to bottom, which cuts a line that is too long. */
export function fullMapLineOf(item: MapItem & { id?: string }): string | undefined {
  return [item.id, assigneeOf(item)].filter(Boolean).join(' · ') || undefined;
}

/** The same line for a box of a fixed width. An ID that is long, or that would not fit, is left out. */
export function mapLineOf(item: MapItem & { id?: string }): string | undefined {
  const assignee = assigneeOf(item);
  const line = [item.id && item.id.length < 20 ? item.id : undefined, assignee].filter(Boolean).join(' · ');
  return (line.length > LINE_LENGTH ? assignee : line) || undefined;
}

export const mapTitleOf = (title: string, status: string): string => (status === 'cancelled' ? `${title} (cancelled)` : title);
