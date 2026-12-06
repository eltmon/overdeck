export interface SlashCommand {
  id: string;
  label: string;
  description: string;
  insert: string;
  category?: string;
  /** PAN-6034: a short muted note at the end of the row, such as "yours" for a personal skill. */
  tag?: string;
}
