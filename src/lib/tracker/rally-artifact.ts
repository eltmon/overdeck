/**
 * Rally artifact identity helpers (PAN-6509 WI-1). Pure: no I/O, no Rally calls.
 *
 * A FormattedID query (`(FormattedID = "US100")`) on Rally's generic `artifact` type matches on
 * the number only, so `DE100` can come back for `US100`. `exactFormattedIdRows` keeps only the
 * rows whose FormattedID equals the requested id. `rallyRefPath` and `rallyObjectId` read the
 * stable identity out of a Rally `_ref`, and `rallyPlainText` turns a discussion post's HTML into
 * the plain text a command is parsed from.
 */

/** `/hierarchicalrequirement/123` or `/portfolioitem/feature/123` inside a full or relative `_ref`. */
const REF_PATH = /\/((?:portfolioitem\/)?[a-z]+)\/(\d+)(?:[/?#]|\.js(?:[?#]|$)|$)/i;

/** '/hierarchicalrequirement/123' from a full or relative Rally _ref; null when it is not an artifact ref. */
export function rallyRefPath(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const match = REF_PATH.exec(ref);
  if (match === null) return null;
  return `/${match[1]!.toLowerCase()}/${match[2]}`;
}

/** The trailing ObjectID of a ref, a '/project/67890' setting or a bare number; null otherwise. */
export function rallyObjectId(ref: unknown): string | null {
  if (typeof ref === 'number') return Number.isSafeInteger(ref) && ref > 0 ? String(ref) : null;
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const match = /\/(\d+)(?:\.js)?\/?(?:[?#].*)?$/.exec(trimmed);
  return match ? match[1]! : null;
}

/** Rows whose FormattedID equals `id` exactly, ignoring case. */
export function exactFormattedIdRows<T>(rows: readonly T[], id: string): T[] {
  const wanted = id.toLowerCase();
  return rows.filter((row) => {
    if (row === null || typeof row !== 'object') return false;
    const formattedId = (row as { readonly FormattedID?: unknown }).FormattedID;
    return typeof formattedId === 'string' && formattedId.toLowerCase() === wanted;
  });
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      // A decoded no-break space reads as a space, like &nbsp;.
      return code === 0xa0 ? ' ' : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Post HTML to plain text: block ends and <br> become newlines, tags go, the five basic entities, &nbsp; and numeric entities are decoded, then trimmed. */
export function rallyPlainText(html: unknown): string {
  if (typeof html !== 'string') return '';
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote|pre|tr)\s*>/gi, '\n');
  const withoutTags = withBreaks.replace(/<[^>]*>/g, '');
  // Entities are decoded after tags are removed, so an encoded '&lt;b&gt;' stays text.
  return decodeEntities(withoutTags).replace(/ /g, ' ').trim();
}
