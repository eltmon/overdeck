/** How a saved plan is written: two-space JSON, like the @overdeck/xbrief package. */
export const planText = (doc: unknown): string => JSON.stringify(doc, null, 2) + '\n';

export const PLAN_CHANGED_MESSAGE = 'The file changed on disk. Export a copy to preserve your draft.';

export const invalidPlanMessage = (reason: string): string => `Shown as JSON because this isn’t a valid xBRIEF plan: ${reason}`;

export const MODEL_UNAVAILABLE_MESSAGE = 'Shown as JSON because the plan viewer could not load. Reload the page to try again.';
