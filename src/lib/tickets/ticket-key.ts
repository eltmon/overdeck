export interface ParsedTicketKey {
  key: string;
  prefix: string;
  number: number;
}

const TICKET_KEY = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;

export function parseTicketKey(text: string): ParsedTicketKey | null {
  const match = TICKET_KEY.exec(text.trim());
  if (!match) return null;
  const prefix = match[1]!.toUpperCase();
  return { key: `${prefix}-${match[2]}`, prefix, number: Number(match[2]) };
}

/** Case-insensitive; no ASCII letter or digit right before the key, no digit right after. */
export function ticketKeyPattern(key: string): RegExp {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?!\\d)`, 'i');
}

export function textNamesTicket(text: string, key: string): boolean {
  return ticketKeyPattern(key).test(text);
}
