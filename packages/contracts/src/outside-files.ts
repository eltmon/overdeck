/**
 * PAN-7858: a file outside of the home folder and the registered projects, which a person can
 * allow Overdeck to show. `outside:<encodeURIComponent(folder)>` names its folder as a root that
 * only the two file readers know; `resolveExplorerRoot` does not.
 */

const PREFIX = "outside:"

export function outsideRootId(folder: string): string {
  return `${PREFIX}${encodeURIComponent(folder)}`
}

/** The folder of an `outside:` root id; null for any other root id and for a malformed one. */
export function parseOutsideRootId(rootId: string): string | null {
  if (!rootId.startsWith(PREFIX)) return null
  try {
    return decodeURIComponent(rootId.slice(PREFIX.length)) || null
  } catch {
    return null
  }
}

export interface OutsideFileState {
  /** `protected`: the file can hold a key, a password or a sign-in, and is never shown. */
  state: "allowed" | "ask" | "protected" | "missing" | "not-a-file"
  place: "project" | "home" | "outside"
  /** The real path, all links followed; the asked path when the file is missing. */
  path: string
  /** `outside:<folder of path>`. */
  rootId: string
  /** The file name, which is the path inside `rootId`. */
  name: string
  /** Names the file on the disk; sent back with the click. */
  identity?: string
  /** The folder that can be allowed. */
  folder?: { path: string; name: string }
  /** Why no folder is offered for an outside file. */
  noFolder?: "disk" | "holds-home"
  /** There was a yes for another file at this path. */
  replaced?: boolean
  /** The caller is a person, who may give the permission. */
  mayAllow: boolean
}

/** GET and DELETE /api/explorer/outside/folders. */
export interface OutsideFolders {
  folders: { path: string; allowedAt: number }[]
}
