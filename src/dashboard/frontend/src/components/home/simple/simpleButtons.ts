/** The buttons of the first screen (PAN-8315): 40 px high, 44 px on a narrow window. */
const BUTTON = 'min-h-10 rounded-md border px-4 py-[7px] text-[15px] font-medium max-[820px]:min-h-11 disabled:cursor-not-allowed disabled:opacity-50';

export const SIMPLE_BUTTON = `${BUTTON} border-border bg-card text-foreground hover:bg-accent`;
export const SIMPLE_PRIMARY_BUTTON = `${BUTTON} border-primary bg-primary text-primary-foreground hover:opacity-90 disabled:hover:opacity-50`;
/** One wide answer with a second line. */
export const SIMPLE_CHOICE = 'block w-full rounded-md border border-border bg-card px-4 py-[13px] text-left text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50';
export const SIMPLE_LINK = 'min-h-10 px-1 py-2 text-[15px] text-muted-foreground hover:text-foreground max-[820px]:min-h-11';
