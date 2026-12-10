// Wiki browse contracts (PAN-6388). A wiki is addressed by an explorer root id
// and the wiki root's path inside that root ("" = the root itself).
// The schemas mirror src/lib/wiki/types.ts field for field; every path in a
// result is relative to the wiki root, with POSIX separators.
import { Schema } from "effect"
import { ExplorerRootId } from "./explorer"

export const WikiKind = Schema.Literals(["karpathy", "okf"])
export type WikiKind = typeof WikiKind.Type

export const WikiRef = Schema.Struct({
  rootId: ExplorerRootId,
  basePath: Schema.String,
  kind: WikiKind,
  /** A short name for menus and tab labels: the wiki folder's name, or the project name for a root-level wiki. */
  label: Schema.String,
  /** True for the project's configured OKF bundle (knowledge_repo or .okf.yml); the Extract button needs it (PAN-6405). */
  bundle: Schema.optional(Schema.Boolean),
})
export type WikiRef = typeof WikiRef.Type

export const WikiRootsInput = Schema.Struct({ rootId: ExplorerRootId })
export type WikiRootsInput = typeof WikiRootsInput.Type
export const WikiRootsResult = Schema.Struct({ wikis: Schema.Array(WikiRef) })
export type WikiRootsResult = typeof WikiRootsResult.Type

export const WikiFrontMatter = Schema.Struct({
  title: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  area: Schema.optional(Schema.String),
  tags: Schema.Array(Schema.String),
  updated: Schema.optional(Schema.String),
  sources: Schema.Array(Schema.String),
  description: Schema.optional(Schema.String),
})
export type WikiFrontMatter = typeof WikiFrontMatter.Type

export const WikiPage = Schema.Struct({ path: Schema.String, title: Schema.String, frontMatter: WikiFrontMatter })
export type WikiPage = typeof WikiPage.Type

export const WikiLink = Schema.Struct({ from: Schema.String, to: Schema.String, line: Schema.Number })
export type WikiLink = typeof WikiLink.Type

export const WikiTocEntry = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  path: Schema.String,
  description: Schema.String,
  line: Schema.Number,
})
export type WikiTocEntry = typeof WikiTocEntry.Type

export const WikiTocPart = Schema.Struct({ title: Schema.String, intro: Schema.String, entries: Schema.Array(WikiTocEntry) })
export type WikiTocPart = typeof WikiTocPart.Type

export const WikiToc = Schema.Struct({ path: Schema.String, parts: Schema.Array(WikiTocPart) })
export type WikiToc = typeof WikiToc.Type

export const WikiIndexInput = Schema.Struct({ rootId: ExplorerRootId, basePath: Schema.String })
export type WikiIndexInput = typeof WikiIndexInput.Type
export const WikiIndexResult = Schema.Struct({
  kind: WikiKind,
  home: Schema.String,
  pages: Schema.Array(WikiPage),
  links: Schema.Array(WikiLink),
  toc: Schema.NullOr(WikiToc),
})
export type WikiIndexResult = typeof WikiIndexResult.Type
