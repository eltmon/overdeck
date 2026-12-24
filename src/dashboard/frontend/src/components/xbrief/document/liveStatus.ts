/**
 * The status the viewer shows for an item (PAN-7198). A plan file always says
 * `pending`; the live status travels beside it, by item or criterion ID.
 */
interface PlanItemLike {
  id?: string;
  status: string;
  items?: PlanItemLike[];
  subItems?: PlanItemLike[];
}

export type StatusReader = (item: PlanItemLike) => string;

/**
 * Reads the live status of an item, unless a draft changed the item's own status:
 * an edit wins over what an agent reports. `base` is the document without edits.
 */
export function statusReader(base: unknown, statuses: Record<string, string> | undefined): StatusReader {
  if (!statuses) return (item) => item.status;
  const saved = new Map<string, string>();
  const walk = (items: PlanItemLike[] | undefined) => {
    for (const item of items ?? []) {
      if (item.id) saved.set(item.id, item.status);
      walk(item.items ?? item.subItems);
    }
  };
  walk((base as { plan: { items: PlanItemLike[] } }).plan.items);
  return (item) => (
    item.id && Object.hasOwn(statuses, item.id) && saved.get(item.id) === item.status ? statuses[item.id]! : item.status
  );
}
