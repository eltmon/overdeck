// PAN-6219: the dashboard routes a link clicked in the browser pane may open
// in the viewer's own dashboard (the "hand-off"). The navigation policy still
// blocks every dashboard URL inside a tab; a viewer's click on a link whose
// path and query match an entry here becomes a prompt instead, and Open loads
// the route in the dashboard. The wire carries the route id and platform id,
// never a URL the page supplied (D-9); `dashboardHandoffPath` builds the path.

/** The bot platform ids of the dashboard's Bots page (`BOT_PLATFORMS` in `botSnippets.ts`, same order). */
export const BOT_PLATFORM_IDS = [
  "hermes",
  "openclaw",
  "grok-build",
  "grok-bot",
  "xai-api",
  "chatgpt",
  "claude",
  "other-mcp",
] as const
export type BotPlatformId = (typeof BOT_PLATFORM_IDS)[number]

export const isBotPlatformId = (value: string): value is BotPlatformId =>
  (BOT_PLATFORM_IDS as readonly string[]).includes(value)

/** The hand-off allow-list: route ids a link may open in the dashboard. */
export const DASHBOARD_HANDOFF_ROUTES = ["bots"] as const
export type DashboardHandoffRoute = (typeof DASHBOARD_HANDOFF_ROUTES)[number]
export const DASHBOARD_HANDOFF_BOTS_PATH = "/bots"

export interface DashboardHandoffTarget {
  readonly route: DashboardHandoffRoute
  readonly connect: BotPlatformId | null
}

/**
 * The route a dashboard URL's path, query and fragment name, or null (FR-2):
 * path exactly `/bots`, no fragment, and a query that is empty or exactly one
 * `connect` parameter naming a known bot platform. The origin is not checked
 * here; the host matcher decides whether the URL is a dashboard URL.
 */
export function parseDashboardHandoffTarget(url: URL): DashboardHandoffTarget | null {
  if (url.pathname !== DASHBOARD_HANDOFF_BOTS_PATH || url.hash !== "") return null
  const params = [...url.searchParams]
  if (params.length === 0) return { route: "bots", connect: null }
  if (params.length !== 1) return null
  const [key, value] = params[0]!
  if (key !== "connect" || !isBotPlatformId(value)) return null
  return { route: "bots", connect: value }
}

/** The same-origin path the dashboard loads for a target: `/bots` or `/bots?connect=<id>`. */
export function dashboardHandoffPath(target: DashboardHandoffTarget): string {
  return target.connect === null
    ? DASHBOARD_HANDOFF_BOTS_PATH
    : `${DASHBOARD_HANDOFF_BOTS_PATH}?connect=${target.connect}`
}
