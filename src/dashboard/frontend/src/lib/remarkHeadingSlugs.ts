/**
 * GitHub-style heading slugs for a Markdown preview (PAN-5337), plus okf#14
 * explicit section IDs (PAN-6566, `## Heading {#id}`).
 *
 * A `#heading` link in a file preview has to match a heading by the same
 * rule GitHub uses, so a link copied from a GitHub-rendered doc still finds
 * its target. `remarkHeadingSlugs` stamps each heading with its anchor as a
 * hast property so the renderer can expose it as `data-heading-slug`; no new
 * npm dependency (no `github-slugger`, no `rehype-slug`). A heading whose
 * last text child ends in `{#id}` uses that id as its anchor instead of an
 * auto slug, and is also stamped `data-heading-id` so a "copy section link"
 * affordance can tell explicit sections from auto-slugged ones.
 */

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
}

const SLUG_STRIP_PATTERN = /[^\p{L}\p{N}\s_-]/gu;
const SLUG_WHITESPACE_PATTERN = /\s/g;

/** The GitHub-style slug for a heading's text: lowercase, punctuation stripped, whitespace dashed. */
export function headingSlug(text: string): string {
  return text.toLowerCase().replace(SLUG_STRIP_PATTERN, '').replace(SLUG_WHITESPACE_PATTERN, '-');
}

/** The heading element stamped with `slug`, or with its GitHub-normalized form; null when none matches. */
export function findHeadingBySlug(container: ParentNode, slug: string): Element | null {
  return (
    container.querySelector(`[data-heading-slug="${CSS.escape(slug)}"]`) ??
    container.querySelector(`[data-heading-slug="${CSS.escape(headingSlug(slug))}"]`)
  );
}

function collectHeadingText(node: MarkdownNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  return (node.children ?? []).map(collectHeadingText).join('');
}

/** okf#14 explicit section ID: whitespace, then `{#id}`, at the end of a heading's last text node. */
export const HEADING_ID_PATTERN = /\s+\{#([A-Za-z0-9][A-Za-z0-9_.:-]*)\}\s*$/;

/** Removes a trailing `{#id}` from the heading's last text node and returns the id; null when there is none. */
function takeHeadingId(node: MarkdownNode): string | null {
  const last = node.children?.[node.children.length - 1];
  if (!last || last.type !== 'text' || last.value === undefined) return null;
  const match = HEADING_ID_PATTERN.exec(last.value);
  if (!match) return null;
  last.value = last.value.slice(0, match.index);
  if (last.value === '') node.children!.pop();
  return match[1];
}

/**
 * Stamps every heading in `tree` with its anchor and returns the anchors in
 * document order. An explicit `{#id}` wins over an auto slug (okf#14); the
 * auto-slug pass seeds its de-dup set with every explicit id so the two
 * never collide.
 */
export function assignHeadingAnchors(tree: MarkdownNode): string[] {
  const headings: MarkdownNode[] = [];
  const collect = (node: MarkdownNode) => {
    if (node.type === 'heading') headings.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(tree);

  const explicitIds = headings.map(takeHeadingId);
  const used = new Set(explicitIds.filter((id): id is string => id !== null));
  const seen = new Map<string, number>();

  return headings.map((node, i) => {
    const explicitId = explicitIds[i];
    if (explicitId !== null) {
      node.data = {
        ...node.data,
        hProperties: { ...node.data?.hProperties, 'data-heading-slug': explicitId, 'data-heading-id': explicitId },
      };
      return explicitId;
    }
    const base = headingSlug(collectHeadingText(node));
    let occurrence = seen.get(base) ?? 0;
    let candidate = occurrence === 0 ? base : `${base}-${occurrence}`;
    while (used.has(candidate)) {
      occurrence += 1;
      candidate = `${base}-${occurrence}`;
    }
    used.add(candidate);
    seen.set(base, occurrence + 1);
    node.data = { ...node.data, hProperties: { ...node.data?.hProperties, 'data-heading-slug': candidate } };
    return candidate;
  });
}

/** A remark plugin that sets a de-duplicated `data-heading-slug` (and, for explicit ids, `data-heading-id`) hast property on every heading. */
export function remarkHeadingSlugs() {
  return (tree: MarkdownNode) => {
    assignHeadingAnchors(tree);
  };
}
