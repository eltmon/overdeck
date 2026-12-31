/** The buttons of the rows in Work, Merge, in the sizes and signals of design/style-guide/STYLE-GUIDE.md. */
const BASE = 'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

export const PRIMARY_BUTTON = `${BASE} border-primary bg-primary text-primary-foreground hover:bg-primary/90`;
export const PLAIN_BUTTON = `${BASE} border-input bg-background text-foreground hover:bg-accent`;
export const DANGER_BUTTON = `${BASE} badge-bg-destructive badge-border-destructive text-destructive-foreground hover:border-destructive`;
export const BUTTON_ICON = 'h-3.5 w-3.5';
