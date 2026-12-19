/**
 * The Monaco model URI of a file (PAN-5187), Monaco-free so it can be
 * imported (and mocked) without pulling in Monaco's setup at import time.
 */

/**
 * The model URI of a file, unique per (root, path), or per (root, path, ref)
 * for a commit tab (PAN-6706), so two roots or two commits of the same file
 * never share a model.
 */
export function codeModelUri(rootId: string, path: string, ref?: string): string {
  if (ref !== undefined) return `overdeck-explorer-at://${encodeURIComponent(rootId)}/${ref}/${path}`
  return `overdeck-explorer://${encodeURIComponent(rootId)}/${path}`
}
