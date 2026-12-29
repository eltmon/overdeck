export interface OwnershipIssue {
  rule:
    | 'ownership-invalid'
    | 'owner-duplicate'
    | 'owner-missing'
    | 'ownership-contradiction'
    | 'interface-conflict'
    | 'interface-one-sided'
    | 'integration-owner-missing'
    | 'integration-owner-duplicate'
    | 'integration-owner-unknown'
    | 'integration-interface-unknown';
  severity: 'error' | 'warn';
  /** The items the issue is about, in plan order. */
  itemIds: string[];
  message: string;
}
export interface OwnershipVerdict {
  /** True when an active item or the plan uses one of the fields. */
  declared: boolean;
  issues: OwnershipIssue[];
}
export function checkOwnership<Item extends { id?: string }>(
  doc: { plan: { items: Item[] } },
  read?: (item: Item) => string,
): OwnershipVerdict;
/** The lines about ownership and shared interfaces in the brief of one item; `[]` when it states nothing. */
export function itemBoundaryLines(doc: { plan: { items: Array<{ id?: string }> } }, itemId: string): string[];
