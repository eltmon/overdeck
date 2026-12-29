export interface SlashCommand {
  id: string;
  label: string;
  description: string;
  insert: string;
  /** PAN-7868: used instead of `insert` when other text stands before the trigger. */
  insertInline?: string;
  category?: string;
  /** PAN-7868: why this row cannot be picked here; it is shown greyed out in place of the description. */
  disabledReason?: string;
  /** PAN-6034: a short muted note at the end of the row, such as "yours" for a personal skill. */
  tag?: string;
}
