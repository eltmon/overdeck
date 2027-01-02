/**
 * The names of the settings page, and the parser that finds paths such as
 * `Settings → Tracker Keys → Connect Jira` in a text (PAN-7826). Pure; shared by the dashboard,
 * the server and the CLI.
 *
 * The settings page renders its nav labels, headings and named controls from these rows, so a
 * changed label changes the page. A place id is the DOM id on the page and the hash of its address
 * (`/settings#tracker-keys-connect-jira`). To rename a place, change `label` and put the old name
 * into `formerly`, so that links in old conversations keep working.
 */
export interface SettingsPlace {
  /** DOM id on the settings page, and the hash of its address. */
  readonly id: string
  readonly label: string
  /** The place this one is inside. Absent: a top-level section. */
  readonly parent?: string
  /** A section that has no entry in the settings nav. */
  readonly nav?: false
  /** Names this place had before. Accepted in answers, refused by `lint:settings-paths`. */
  readonly formerly?: readonly string[]
  /** The phone has its own setting of this name. */
  readonly phone?: true
}

/**
 * Every place a path can name. The top-level rows are in nav order; the first row is where
 * Settings opens without a section.
 */
export const SETTINGS_PLACES = [
  { id: "appearance", label: "Appearance", phone: true },

  { id: "model-routing", label: "Model Routing", formerly: ["Roles"] },
  { id: "model-routing-roles", label: "Role Models", parent: "model-routing" },

  { id: "providers", label: "Providers" },
  { id: "provider-opencode", label: "OpenCode Zen", parent: "providers" },
  { id: "provider-opencode-go", label: "OpenCode Go", parent: "providers" },
  { id: "provider-grok", label: "Grok Build", parent: "providers" },
  { id: "provider-anthropic", label: "Anthropic", parent: "providers" },
  { id: "provider-openai", label: "OpenAI", parent: "providers" },
  { id: "provider-google", label: "Google", parent: "providers" },
  { id: "provider-google-credential", label: "Antigravity credential", parent: "provider-google" },
  { id: "provider-kimi", label: "Kimi (Moonshot)", parent: "providers" },
  { id: "provider-zai", label: "Zhipu (GLM)", parent: "providers" },
  { id: "provider-minimax", label: "MiniMax", parent: "providers" },
  { id: "provider-mimo", label: "Xiaomi MiMo", parent: "providers" },
  { id: "provider-nous", label: "Nous Portal", parent: "providers" },
  { id: "provider-meta", label: "Meta (Muse)", parent: "providers" },
  { id: "provider-dashscope", label: "Alibaba DashScope", parent: "providers" },
  { id: "provider-xai", label: "xAI API (Grok)", parent: "providers" },
  { id: "provider-openrouter", label: "OpenRouter", parent: "providers" },
  { id: "ollama", label: "Ollama", parent: "providers" },
  { id: "custom-gateways", label: "Custom gateways", parent: "providers" },

  { id: "permissions", label: "Permissions" },
  { id: "security", label: "Security" },
  { id: "security-outside-folders", label: "Folders outside your projects", parent: "security" },
  { id: "agent-isolation", label: "Agent isolation", nav: false },
  { id: "computer-use", label: "Computer Use" },
  { id: "coding-agents", label: "Coding Agents" },
  { id: "tiered-execution", label: "Tiered Execution" },
  { id: "swarming", label: "Swarming" },
  { id: "cloister", label: "Cloister" },
  { id: "close-out", label: "Close-out" },
  { id: "merge-train-batching", label: "Merge Train" },
  { id: "session-vault", label: "Session Vault" },

  { id: "anywhere", label: "Anywhere" },
  { id: "anywhere-set-up-phone", label: "Set up a phone", parent: "anywhere" },
  { id: "anywhere-pair-device", label: "Pair a device", parent: "anywhere" },
  { id: "anywhere-copy-mcp-url", label: "Copy MCP URL", parent: "anywhere" },
  { id: "anywhere-account-title", label: "Account", parent: "anywhere" },
  { id: "anywhere-devices", label: "Paired devices", parent: "anywhere" },
  { id: "anywhere-machines", label: "Machines", parent: "anywhere" },
  { id: "anywhere-link-machine", label: "Link a machine", parent: "anywhere-machines" },
  { id: "anywhere-triggers", label: "Triggers", parent: "anywhere" },
  { id: "anywhere-integrations", label: "Integrations", parent: "anywhere" },
  { id: "anywhere-automatic-approval", label: "Automatic approval", parent: "anywhere" },
  { id: "anywhere-bots", label: "Bots", parent: "anywhere" },
  { id: "anywhere-connect-bot", label: "Connect a bot", parent: "anywhere-bots" },
  { id: "anywhere-public-mcp", label: "Public MCP for hosted bots", parent: "anywhere" },

  { id: "remote", label: "Remote" },
  { id: "access-tokens", label: "Access Tokens" },
  { id: "voice", label: "Voice" },

  { id: "conversations", label: "Conversations" },
  { id: "conversations-handoff-model", label: "Handoff author model", parent: "conversations" },
  { id: "conversation-search", label: "Conversation Search", parent: "conversations" },

  { id: "memory", label: "Memory" },
  { id: "background-ai", label: "Background AI" },
  { id: "terminal", label: "Terminal" },

  { id: "browser", label: "Browser" },
  { id: "browser-engine", label: "Engine", parent: "browser" },
  { id: "browser-general", label: "General", parent: "browser" },
  { id: "browser-network", label: "Network", parent: "browser" },
  { id: "browser-profiles", label: "Profiles", parent: "browser" },
  { id: "browser-cookies", label: "Session & cookies", parent: "browser" },
  { id: "browser-sites", label: "Site settings", parent: "browser" },
  { id: "browser-identity", label: "Browser identity", parent: "browser" },
  { id: "browser-passwords", label: "Passwords & passkeys", parent: "browser" },
  { id: "browser-agents", label: "Agents & memory", parent: "browser" },
  { id: "browser-extensions", label: "Extensions", parent: "browser" },
  { id: "browser-desktop", label: "Desktop app", parent: "browser" },

  { id: "tts", label: "TTS" },

  { id: "tracker-keys", label: "Tracker Keys" },
  { id: "tracker-keys-connect-jira", label: "Connect Jira", parent: "tracker-keys" },
  { id: "tracker-keys-linear", label: "Linear", parent: "tracker-keys" },
  { id: "tracker-keys-github", label: "GitHub", parent: "tracker-keys" },
  { id: "tracker-keys-gitlab", label: "GitLab", parent: "tracker-keys" },
  { id: "tracker-keys-rally", label: "Rally", parent: "tracker-keys" },

  { id: "github-identities", label: "GitHub" },
  { id: "network", label: "Network" },
  { id: "usage", label: "Usage" },
  { id: "currency", label: "Currency" },
  { id: "diff", label: "Diff" },

  { id: "desktop", label: "Desktop App", formerly: ["Desktop"] },
  { id: "desktop-auto-start", label: "Auto-start", parent: "desktop" },

  { id: "maintenance", label: "Maintenance" },
  { id: "telemetry", label: "Telemetry" },
  { id: "experimental", label: "Experimental" },
] as const satisfies readonly SettingsPlace[]

export type SettingsPlaceId = (typeof SETTINGS_PLACES)[number]["id"]

const PLACES_BY_ID: ReadonlyMap<string, SettingsPlace> = new Map(SETTINGS_PLACES.map((place) => [place.id, place]))

export function isSettingsPlaceId(id: string): id is SettingsPlaceId {
  return PLACES_BY_ID.has(id)
}

export function settingsPlaceLabel(id: SettingsPlaceId): string {
  return PLACES_BY_ID.get(id)!.label
}

/** The place and the places around it, top-level first. */
export function settingsPlaceChain(id: SettingsPlaceId): readonly SettingsPlace[] {
  const chain: SettingsPlace[] = []
  for (let place = PLACES_BY_ID.get(id); place; place = place.parent ? PLACES_BY_ID.get(place.parent) : undefined) {
    chain.unshift(place)
  }
  return chain
}

/** The whole path of a place: `Settings → Tracker Keys → Connect Jira`. */
export function settingsPathText(id: SettingsPlaceId): string {
  return ["Settings", ...settingsPlaceChain(id).map((place) => place.label)].join(" → ")
}

/** The dashboard address of a place; `null` is the top of the settings page. */
export function settingsPlaceHref(id: SettingsPlaceId | null): string {
  return id === null ? "/settings" : `/settings#${id}`
}

export interface SettingsPathStep {
  /** Range of the name in the text, without quotes and arrows. */
  readonly start: number
  readonly end: number
  /** `null`: the word `Settings` itself. */
  readonly id: SettingsPlaceId | null
}

export interface SettingsPathMatch {
  /** The known start of the path. Empty when its first name is unknown: then nothing is linked. */
  readonly steps: readonly SettingsPathStep[]
  /** The first name that is no place, or `null` when the whole path is known. */
  readonly unknown: string | null
}

export interface FindSettingsPathsOptions {
  /** Also accept the names places had before. */
  readonly formerly?: boolean
  readonly places?: readonly SettingsPlace[]
}

/** White space with at most one line break. */
const GAP = String.raw`[^\S\n]*(?:\n[^\S\n]*)?`
const ARROW = String.raw`(?:→|->|>|›)`
const ROOT_RE = /(?<![\p{L}\p{N}_-])Settings(?![\p{L}\p{N}_-]*[\p{L}\p{N}_])/gu
const NEXT_RE = new RegExp(`["”]?${GAP}${ARROW}${GAP}["“]?`, "uy")
const ARROW_BEFORE_RE = new RegExp(`${ARROW}["“\\s]*$`, "u")
/** `System Settings`, `GitHub's Settings`: the settings of another product (D-5). */
const OTHER_PRODUCT_BEFORE_RE =
  /(?<![\p{L}\p{N}_])(?:system|android|ios|macos|windows|xcode|github|gitlab|linear|jira|slack|google|repo|repository|project)(?:['’]s)?["“\s]+$/iu
const UNKNOWN_NAME_RE = /[^→›>\n"“”.,;:!?()[\]{}<`*|—]*/uy
/** Enough text before `Settings` to see the word or arrow that stands there. */
const LOOK_BEHIND = 40

interface NameMatcher {
  readonly id: SettingsPlaceId
  readonly length: number
  readonly former: boolean
  readonly pattern: RegExp
}

const matcherCache = new WeakMap<readonly SettingsPlace[], ReadonlyMap<string | null, readonly NameMatcher[]>>()

function nameMatcher(place: SettingsPlace, name: string, former: boolean): NameMatcher {
  const words = name.split(" ").map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`))
  const space = String.raw`(?:[^\S\n]+(?:\n[^\S\n]*)?|\n[^\S\n]*)`
  return {
    id: place.id as SettingsPlaceId,
    length: name.length,
    former,
    pattern: new RegExp(`${words.join(space)}(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}_])`, "iuy"),
  }
}

/** The names under each place, longest first. */
function nameMatchers(places: readonly SettingsPlace[]): ReadonlyMap<string | null, readonly NameMatcher[]> {
  const cached = matcherCache.get(places)
  if (cached) return cached
  const byParent = new Map<string | null, NameMatcher[]>()
  for (const place of places) {
    const siblings = byParent.get(place.parent ?? null) ?? []
    siblings.push(nameMatcher(place, place.label, false))
    for (const name of place.formerly ?? []) siblings.push(nameMatcher(place, name, true))
    byParent.set(place.parent ?? null, siblings)
  }
  for (const siblings of byParent.values()) siblings.sort((a, b) => b.length - a.length)
  matcherCache.set(places, byParent)
  return byParent
}

/** Match a sticky pattern at `index`; the end of the match, or -1. */
function matchAt(pattern: RegExp, text: string, index: number): number {
  pattern.lastIndex = index
  return pattern.test(text) ? pattern.lastIndex : -1
}

/**
 * Find the settings paths in a text. A path is `Settings`, an arrow (`→`, `->`, `>` or `›`) and the
 * names of nested places. It ends at the first name that is no place, which `unknown` reports.
 */
export function findSettingsPaths(text: string, options: FindSettingsPathsOptions = {}): SettingsPathMatch[] {
  if (!text.includes("Settings")) return []
  const matchers = nameMatchers(options.places ?? SETTINGS_PLACES)
  const matches: SettingsPathMatch[] = []
  let searched = 0
  for (const root of text.matchAll(ROOT_RE)) {
    if (root.index < searched) continue
    const before = text.slice(Math.max(0, root.index - LOOK_BEHIND), root.index)
    if (ARROW_BEFORE_RE.test(before) || OTHER_PRODUCT_BEFORE_RE.test(before)) continue

    let end = root.index + root[0].length
    let parent: SettingsPlaceId | null = null
    let unknown: string | null = null
    const steps: SettingsPathStep[] = [{ start: root.index, end, id: null }]
    for (;;) {
      const start = matchAt(NEXT_RE, text, end)
      if (start < 0) break
      let nameEnd = -1
      const place: NameMatcher | undefined = matchers.get(parent)?.find((candidate) => {
        if (candidate.former && !options.formerly) return false
        nameEnd = matchAt(candidate.pattern, text, start)
        return nameEnd >= 0
      })
      if (!place) {
        unknown = text.slice(start, matchAt(UNKNOWN_NAME_RE, text, start)).trim() || null
        break
      }
      steps.push({ start, end: nameEnd, id: place.id })
      parent = place.id
      end = nameEnd
    }
    searched = end
    if (steps.length > 1) matches.push({ steps, unknown })
    else if (unknown !== null) matches.push({ steps: [], unknown })
  }
  return matches
}
