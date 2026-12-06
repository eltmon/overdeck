/**
 * The dashboard hand-off's page script (PAN-6219 WI-4, D-2, D-3, D-5).
 * dashboard-handoff.ts injects it into every document of a tab in the isolated world
 * `overdeck-handoff`, where page script can neither see nor redefine it, and it reports
 * through the world-scoped `__overdeckHandoff` binding with the clicked URL as a string.
 *
 * Only the top frame listens. One window `click` listener in the bubble phase, so the
 * page's own element and document listeners run first, reports and cancels a click only
 * when it is a viewer's plain same-tab activation of a link to an allow-listed dashboard
 * route: `isTrusted`, not already cancelled, the primary button, no modifier key, an
 * `<a href>` on the event's composed path (so open shadow roots count) without `download`, and an effective target (the anchor's, else `<base
 * target>`) of '', `_self`, `_top` or `_parent`. `preventDefault()` keeps the tab on its
 * page with no request issued; the host then decides whether to offer the prompt.
 *
 * The matcher is `DASHBOARD_HANDOFF_MATCH_BODY`, a plain-JavaScript copy of the contracts
 * `parseDashboardHandoffTarget` and the host's `isDashboardUrl`; a shared table test runs
 * both (NFR-2). Its config is baked in as JSON when the tab is created. The script uses
 * no `eval` and no `new Function`: the body is inlined as a function declaration.
 * Plain ES2020, no imports: it runs as given.
 */
import { BOT_PLATFORM_IDS, BROWSER_URL_MAX_LENGTH, DASHBOARD_HANDOFF_BOTS_PATH } from '@overdeck/contracts';

import type { DashboardHandoffConfig } from './dashboard-handoff-match.js';

export const DASHBOARD_HANDOFF_WORLD = 'overdeck-handoff';
export const DASHBOARD_HANDOFF_BINDING = '__overdeckHandoff';

/**
 * The matcher as plain ES2020 function-body source: `(config, href) => boolean` (NFR-2).
 * `config` is `{ origins, hosts, path, platforms, urlMax }`.
 */
export const DASHBOARD_HANDOFF_MATCH_BODY = `
  if (typeof href !== "string" || href.length > config.urlMax) return false;
  let url;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^\\[|\\]$/g, "").replace(/\\.+$/, "");
  if (!config.origins.includes(url.origin) && !config.hosts.includes(host)) return false;
  if (url.pathname !== config.path || url.hash !== "") return false;
  const params = [...url.searchParams];
  if (params.length === 0) return true;
  return params.length === 1 && params[0][0] === "connect" && config.platforms.includes(params[0][1]);
`;

/** The document-start script for a tab: the D-5 click listener with `config` embedded as JSON. */
export function dashboardHandoffScript(config: DashboardHandoffConfig): string {
  const scriptConfig = {
    origins: config.origins,
    hosts: config.hosts,
    path: DASHBOARD_HANDOFF_BOTS_PATH,
    platforms: BOT_PLATFORM_IDS,
    urlMax: BROWSER_URL_MAX_LENGTH,
  };
  return `(() => {
  if (window !== window.top || globalThis.__overdeckHandoffInstalled) return;
  globalThis.__overdeckHandoffInstalled = true;
  const binding = globalThis[${JSON.stringify(DASHBOARD_HANDOFF_BINDING)}];
  if (typeof binding !== "function") return;
  const CONFIG = ${JSON.stringify(scriptConfig)};
  function matches(config, href) {${DASHBOARD_HANDOFF_MATCH_BODY}}
  const SAME_TAB = ["", "_self", "_top", "_parent"];
  window.addEventListener("click", (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    // The composed path crosses open shadow roots; at the window, event.target is the shadow host.
    const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement && node.hasAttribute("href"));
    if (!anchor || anchor.hasAttribute("download")) return;
    const base = document.querySelector("base[target]");
    const target = anchor.hasAttribute("target") ? anchor.target : base ? base.target : "";
    if (!SAME_TAB.includes(target.toLowerCase())) return;
    const href = anchor.href;
    if (!matches(CONFIG, href)) return;
    event.preventDefault();
    try {
      binding(href);
    } catch {}
  });
})()`;
}
