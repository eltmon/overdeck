// Portable code links (PAN-6657).
//
// A portable link names a repository and a path inside it, never a disk path:
// `<base>/open?repo=<repo key>&path=<repo-relative path>[&line][&column][&ref]`.
// Each viewer's Overdeck resolves the repo key to its own checkout, so a link
// made on one machine opens the same file on another.
//
// A repo key is host + repository path with no scheme, userinfo, port or
// `.git` (`github.com/eltmon/overdeck`), compared case-insensitively. Links
// come from pages other people wrote, so every field has a `isSafe*` check the
// server runs before any git call. Pure: no runtime imports.

/** The link base, identical on every machine. PAN-6707 replaces it with a stable public entry point. */
export const PORTABLE_LINK_BASE = "http://localhost:3011"

export interface CodeLinkParams {
  readonly repo: string
  /** Repo-relative POSIX path; `''` is the repository root. */
  readonly path: string
  readonly line?: number
  readonly column?: number
  readonly ref?: string
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const SCHEME_FORM = /^(https?|ssh|git):\/\//i
const SCP_FORM = /^[^\s@/:]+@([^\s@/:]+):(.+)$/
const REPO_KEY_SHAPE = /^[a-z0-9.-]+(\/[A-Za-z0-9._~-]+)+$/
const LINK_REF_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const MAX_REPO_KEY_LENGTH = 300
const MAX_PATH_LENGTH = 4096

/** Forges whose repo keys need an owner and a repository segment. */
const OWNER_REPO_HOSTS = new Set(["github.com", "gitlab.com"])

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "")
}

function stripRepoSuffix(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "")
}

/** A normalised repo key: lowercase host, safe characters, no `.`/`..` segment, ≤300 chars. */
export function isSafeRepoKey(key: string): boolean {
  if (key.length > MAX_REPO_KEY_LENGTH || !REPO_KEY_SHAPE.test(key)) return false
  const [host, ...segments] = key.split("/")
  if (segments.some((segment) => segment === "." || segment === "..")) return false
  if (host !== undefined && OWNER_REPO_HOSTS.has(host) && segments.length < 2) return false
  return true
}

function keyFromParts(host: string, rawPath: string): string | null {
  const path = stripRepoSuffix(rawPath)
  if (path === "") return null
  const segments = path.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null
  const key = `${normalizeHost(host)}/${path}`
  return isSafeRepoKey(key) ? key : null
}

/** `github.com/o/r` from any origin URL form; null for local paths or unparseable input. */
export function repoKeyFromRemoteUrl(url: string): string | null {
  const trimmed = url.trim()
  if (trimmed === "" || CONTROL_CHARS.test(trimmed) || trimmed.startsWith("-")) return null
  if (SCHEME_FORM.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    if (parsed.hostname === "") return null
    return keyFromParts(parsed.hostname, parsed.pathname)
  }
  const scp = SCP_FORM.exec(trimmed)
  if (scp?.[1] !== undefined && scp[2] !== undefined) return keyFromParts(scp[1], scp[2])
  return null
}

/** A key or a remote URL → normalised key (lowercase host, no `www.`, no `.git`); null when invalid. */
export function normalizeRepoKey(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.includes("://") || SCP_FORM.test(trimmed)) return repoKeyFromRemoteUrl(trimmed)
  const stripped = trimmed.replace(/\/+$/, "").replace(/\.git$/, "")
  const slash = stripped.indexOf("/")
  if (slash <= 0) return null
  const key = `${normalizeHost(stripped.slice(0, slash))}${stripped.slice(slash)}`
  return isSafeRepoKey(key) ? key : null
}

/** Case-insensitive repo key equality. */
export function repoKeysEqual(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** A repo-relative POSIX path: `''`, or non-empty segments that are not `.`/`..`, no `\`, no leading `/`. */
export function isSafeRepoRelativePath(path: string): boolean {
  if (path === "") return true
  if (path.length > MAX_PATH_LENGTH) return false
  if (path.startsWith("/") || path.includes("\\") || CONTROL_CHARS.test(path)) return false
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

/** A commit sha or branch-like ref that git cannot read as an option or a reflog expression. */
export function isSafeLinkRef(ref: string): boolean {
  if (!LINK_REF_SHAPE.test(ref)) return false
  return !ref.includes("..") && !ref.includes("@{") && !ref.endsWith("/") && !ref.endsWith(".lock")
}

/** The portable link: `<base>/open?repo=…[&path=…][&line=…][&column=…][&ref=…]`. */
export function codeLinkUrl(params: CodeLinkParams, base: string = PORTABLE_LINK_BASE): string {
  const query = new URLSearchParams()
  query.append("repo", params.repo)
  if (params.path !== "") query.append("path", params.path)
  if (params.line !== undefined) query.append("line", String(params.line))
  if (params.column !== undefined) query.append("column", String(params.column))
  if (params.ref !== undefined) query.append("ref", params.ref)
  return `${base.replace(/\/+$/, "")}/open?${query.toString()}`
}

function encodeSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/")
}

function repoHost(repo: string): string {
  const slash = repo.indexOf("/")
  return (slash === -1 ? repo : repo.slice(0, slash)).toLowerCase()
}

/** The forge page for the link's file (GitHub, GitLab), or the repo's https home on other hosts. */
export function codeLinkWebUrl(params: CodeLinkParams): string {
  const home = `https://${params.repo}`
  const host = repoHost(params.repo)
  if (!OWNER_REPO_HOSTS.has(host) || params.path === "") return home
  const ref = encodeSegments(params.ref ?? "HEAD")
  const blob = host === "gitlab.com" ? "-/blob" : "blob"
  const anchor = params.line !== undefined ? `#L${params.line}` : ""
  return `${home}/${blob}/${ref}/${encodeSegments(params.path)}${anchor}`
}

/** The https clone URL for a repo key. */
export function codeLinkCloneUrl(repo: string): string {
  return `https://${repo}.git`
}

/** A short name for the repo's host: `GitHub`, `GitLab`, or the host itself. */
export function codeLinkHostLabel(repo: string): string {
  const host = repoHost(repo)
  if (host === "github.com") return "GitHub"
  if (host === "gitlab.com") return "GitLab"
  return host
}
