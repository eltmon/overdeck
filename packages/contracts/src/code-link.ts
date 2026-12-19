// Portable code links (PAN-6657, PAN-6707).
//
// A portable link names a repository and a path inside it, never a disk path. The five link
// parameters (`repo`, `path`, `line`, `column`, `ref`) ride in two forms: `codeLinkUrl` builds
// `<entry point>/open#repo=<repo key>&path=<repo-relative path>[&line][&column][&ref]`, with the
// parameters in the fragment so the entry point never receives them (PAN-6707 D-3);
// `dashboardOpenUrl` builds `<dashboard origin>/open?...`, the query form a dashboard's `/open`
// page reads (PAN-6657), which the entry point forwards to. Each viewer's Overdeck resolves the
// repo key to its own checkout, so a link made on one machine opens the same file on another.
//
// A repo key is host + repository path with no scheme, userinfo, port or
// `.git` (`github.com/eltmon/overdeck`), compared case-insensitively. Links
// come from pages other people wrote, so every field has a `isSafe*` check the
// server runs before any git call. Pure: no runtime imports.

/** The public entry point every portable link starts with (PAN-6707 D-2). Changing it breaks every link already shared. */
export const CODE_LINK_ENTRY_ORIGIN = "https://links.overdeck.ai"
/** The form's prefill on the entry point: the shipped default dashboard address. Never read from a URL. */
export const DEFAULT_DASHBOARD_ORIGIN = "http://localhost:3011"

/** The base of every portable link: the public entry point, the same on every machine (PAN-6707). */
export const PORTABLE_LINK_BASE = CODE_LINK_ENTRY_ORIGIN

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

/** The five link parameters in their fixed order: repo, path (omitted when ''), line, column, ref. */
export function codeLinkQuery(params: CodeLinkParams): string {
  const query = new URLSearchParams()
  query.append("repo", params.repo)
  if (params.path !== "") query.append("path", params.path)
  if (params.line !== undefined) query.append("line", String(params.line))
  if (params.column !== undefined) query.append("column", String(params.column))
  if (params.ref !== undefined) query.append("ref", params.ref)
  return query.toString()
}

/** `<base>/open#<codeLinkQuery>`: the parameters ride in the fragment, so the entry point never receives them (PAN-6707 D-3). */
export function codeLinkUrl(params: CodeLinkParams, base: string = PORTABLE_LINK_BASE): string {
  return `${base.replace(/\/+$/, "")}/open#${codeLinkQuery(params)}`
}

/** `<origin>/open?<codeLinkQuery>`: the form a dashboard's /open page reads (PAN-6657). */
export function dashboardOpenUrl(params: CodeLinkParams, dashboardOrigin: string): string {
  return `${dashboardOrigin.replace(/\/+$/, "")}/open?${codeLinkQuery(params)}`
}

/** The desktop app's OS URL scheme (PAN-6723). The internal `overdeck://app/` file protocol shares the name but never sees OS links. */
export const DESKTOP_LINK_SCHEME = "overdeck"

/** `overdeck://open?<codeLinkQuery>`: the link the links page hands the OS to open in the desktop app (PAN-6723 D-1). */
export function desktopOpenUrl(params: CodeLinkParams): string {
  return `${DESKTOP_LINK_SCHEME}://open?${codeLinkQuery(params)}`
}

/**
 * Link parameters from an `overdeck://open?…` URL; null for any other URL or invalid parameters (PAN-6723 D-1).
 * The host of a non-special scheme keeps its case and folds in a port, so `OPEN` and `open:99` fail the exact
 * host check. The fragment is ignored; `parseCodeLinkQuery` validates every field and drops unknown keys.
 */
export function parseDesktopOpenUrl(url: string): CodeLinkParams | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== `${DESKTOP_LINK_SCHEME}:`) return null
  if (parsed.host !== "open" || parsed.username !== "" || parsed.password !== "") return null
  if (parsed.pathname !== "" && parsed.pathname !== "/") return null
  return parseCodeLinkQuery(parsed.search)
}

const LINE_OR_COLUMN_SHAPE = /^[1-9][0-9]{0,8}$/

/** Validates and normalizes link parameters from a query or fragment string (leading `?` or `#` allowed); null when invalid. */
export function parseCodeLinkQuery(raw: string): CodeLinkParams | null {
  const rest = raw.startsWith("#") || raw.startsWith("?") ? raw.slice(1) : raw
  const q = new URLSearchParams(rest)
  const repo = normalizeRepoKey(q.get("repo") ?? "")
  if (repo === null) return null
  const path = q.get("path") ?? ""
  if (!isSafeRepoRelativePath(path)) return null

  const rawLine = q.get("line")
  if (rawLine !== null && !LINE_OR_COLUMN_SHAPE.test(rawLine)) return null
  const line = rawLine !== null ? Number(rawLine) : undefined

  const rawColumn = q.get("column")
  if (rawColumn !== null && !LINE_OR_COLUMN_SHAPE.test(rawColumn)) return null
  const column = rawColumn !== null ? Number(rawColumn) : undefined

  const rawRef = q.get("ref")
  if (rawRef !== null && !isSafeLinkRef(rawRef)) return null
  const ref = rawRef ?? undefined

  return {
    repo,
    path,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(ref !== undefined ? { ref } : {}),
  }
}

/** Link parameters from a whole portable link: the fragment when it has one, else the query. */
export function parseCodeLinkUrl(url: string): CodeLinkParams | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  return u.hash.length > 1 ? parseCodeLinkQuery(u.hash) : parseCodeLinkQuery(u.search)
}

/** An http(s) origin from what a viewer typed; null for anything else. */
export function normalizeDashboardOrigin(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed === "") return null
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return null
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  if (u.hostname === "") return null
  if (u.username !== "" || u.password !== "") return null
  return u.origin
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
