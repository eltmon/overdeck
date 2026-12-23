export function parse(text: string, original?: unknown): unknown;
/** Throws the first problem; returns compatibility notes. */
export function validate(doc: unknown, original?: unknown): string[];
/** False for a document version this package cannot save. */
export function canSave(doc: unknown): boolean;
export function isXbriefName(name: string): boolean;
/** `{ plan }` for a valid document, `{ reason }` for a file that claims to be one and is not, null for any other file. */
export function recognize(name: string, text: string): { plan: unknown; reason?: undefined } | { reason: string; plan?: undefined } | null;
