/**
 * Dashboard hand-off matcher (PAN-6219 WI-3).
 *
 * Decides whether a link a viewer clicked in a tab names a dashboard route on
 * the hand-off allow-list. A dashboard URL is an `http:`/`https:` URL whose
 * origin is a trusted origin, or whose host is one of the navigation policy's
 * blocked hosts on any port; every such URL stays hard-blocked in the tab
 * (`navigation-policy.ts` is unchanged). The page script
 * (`dashboard-handoff-script.ts`) carries a plain-JavaScript copy of this
 * matcher, and the host re-validates every report with this one (D-4).
 */
import { BROWSER_URL_MAX_LENGTH, parseDashboardHandoffTarget, type DashboardHandoffTarget } from '@overdeck/contracts';

import { normalizeHost, type NavigationPolicyInput } from './navigation-policy.js';

/** What the page script and the host need to recognize a dashboard URL (D-3). */
export interface DashboardHandoffConfig {
  /** Trusted origins, normalized with `new URL(o).origin`. */
  readonly origins: readonly string[];
  /** `NavigationPolicyInput.blockedHosts`: dashboard hosts on any port. */
  readonly hosts: readonly string[];
}

export function dashboardHandoffConfig(input: NavigationPolicyInput): DashboardHandoffConfig {
  const origins = new Set<string>();
  for (const origin of input.trustedOrigins) {
    try {
      origins.add(new URL(origin).origin);
    } catch {
      // An unparseable origin names no dashboard.
    }
  }
  return { origins: [...origins], hosts: [...input.blockedHosts] };
}

/** Whether `url` is a dashboard URL (http/https; origin in `origins`, or normalized host in `hosts`). */
export function isDashboardUrl(url: URL, config: DashboardHandoffConfig): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return config.origins.includes(url.origin) || config.hosts.includes(normalizeHost(url.hostname));
}

/** The hand-off target of a clicked URL, or null: a dashboard URL whose path and query match (FR-2). */
export function matchDashboardHandoff(href: string, config: DashboardHandoffConfig): DashboardHandoffTarget | null {
  if (href.length > BROWSER_URL_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!isDashboardUrl(url, config)) return null;
  return parseDashboardHandoffTarget(url);
}
