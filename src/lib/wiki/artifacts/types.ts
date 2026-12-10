/**
 * Types for claude.ai artifacts brought into a wiki (PAN-6400): snapshots,
 * extracted diagrams and the diagrams.yaml manifest. See
 * `.pan/drafts/pan-6400.md`, "The on-disk format".
 */

/** How a diagram was made from its artifact. */
export type DiagramMethod = 'copied' | 'rebuilt' | 'source' | 'screenshot';

/** One entry of `<assets>/diagrams.yaml`. Keys are written in this order. */
export interface DiagramEntry {
  id: string;
  /** Relative to the assets folder. */
  file: string;
  /** The chart's data, relative to the assets folder; rebuilt diagrams only. */
  data?: string;
  title: string;
  source_slug: string;
  source_version: string;
  source_title: string;
  source_url: string;
  /** YYYY-MM-DD of the artifact's updated_at. */
  source_date: string;
  method: DiagramMethod;
  /** `sha256:` + hex of the diagram file. */
  content_hash: string;
  /** Wiki-root-relative paths of the pages that embed it. */
  pages: string[];
  status: 'current' | 'superseded';
  alt: string;
  needs_review: boolean;
}

export interface DiagramManifest {
  version: 1;
  diagrams: DiagramEntry[];
}

/** `meta.yaml` of a snapshot folder. */
export interface ArtifactMeta {
  slug: string;
  version: string;
  title: string;
  url: string;
  updated_at: string;
  kind: 'html' | 'markdown' | 'text' | 'other';
  fetched_at: string;
  fetched_by: 'file' | 'url' | 'tool';
}

/** `<slug>@<version>`. */
export interface ArtifactRef {
  slug: string;
  version: string;
}

/** One diagram an extractor found (WI-3, WI-4). Declared here so the three extractors do not import each other. */
export interface ExtractedDiagram {
  method: DiagramMethod;
  ext: 'svg' | 'mmd';
  title: string;
  /**
   * True when `title` is the positional fallback ('Diagram <n>', 'Chart <n>',
   * 'Mermaid <n>'). Such a title never goes into `content`, so the content
   * hash does not change when a diagram is inserted earlier in the page, and
   * the extraction run never matches on it (review of PAN-6400, D8).
   */
  fallbackTitle?: boolean;
  content: string;
  data?: unknown;
}

/** An element an extractor could not turn into a diagram. hint: a short locator such as 'figure 3: "Sources by type"'. */
export interface Unsupported {
  kind: string;
  reason: string;
  hint: string;
}

/**
 * What an extractor makes of one candidate element: a diagram, an
 * unsupported report, or null when the element is not a candidate (an icon,
 * a nested match). The extraction run walks the page once and asks each
 * extractor per element, so diagrams keep document order (WI-5).
 */
export type ExtractedElement = { diagram: ExtractedDiagram } | { unsupported: Unsupported } | null;
