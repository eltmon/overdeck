/**
 * The anchors a Markdown body renders (PAN-6566): the same parse (remark-parse
 * + remark-gfm) and the same rule (assignHeadingAnchors) as a located preview,
 * so a caller can tell during render whether a #fragment will find a heading.
 */
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { assignHeadingAnchors, headingSlug } from './remarkHeadingSlugs';

export function sectionAnchors(markdown: string): ReadonlySet<string> {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  return new Set(assignHeadingAnchors(tree as unknown as Parameters<typeof assignHeadingAnchors>[0]));
}

/** True when `fragment` finds a heading the way findHeadingBySlug does: exact, else GitHub-normalized. */
export function hasSection(anchors: ReadonlySet<string>, fragment: string): boolean {
  return anchors.has(fragment) || anchors.has(headingSlug(fragment));
}
