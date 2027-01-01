/**
 * The address of Home, and the addresses that lead there since the page Loop ended (PAN-8037). Home reads its project
 * from `project`, the parameter that Work uses.
 *
 * See docs/DASHBOARD-ARCHITECTURE.md "Work destination routes (PAN-6510)".
 */
const LOOP_PATHS: ReadonlySet<string> = new Set(['/loop', '/work/loop']);
/** The issue drawer opens over Home too. Everything else belonged to Loop or to Work. */
const DRAWER_PARAMS = ['issue', 'tab', 'agent'] as const;

export function homeUrl(project?: string | null): string {
  return project ? `/?${new URLSearchParams({ project })}` : '/';
}

/** Opens Home, for the given project or for all. */
export function openHome(project?: string | null): void {
  window.history.pushState({ tab: 'home' }, '', homeUrl(project));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** Where an old address of Loop leads, or null for another path. */
export function loopRedirect(pathname: string, search: string): string | null {
  if (!LOOP_PATHS.has(pathname)) return null;
  const from = new URLSearchParams(search);
  // The older form named several projects; Home shows one or all.
  const old = (from.get('projects') ?? '').split(',').map((key) => key.trim()).filter(Boolean);
  const url = homeUrl(from.get('project') || (old.length === 1 ? old[0] : null));
  const drawer = new URLSearchParams();
  for (const key of DRAWER_PARAMS) {
    const value = from.get(key);
    if (value) drawer.set(key, value);
  }
  const rest = drawer.toString();
  return rest ? `${url}${url.includes('?') ? '&' : '?'}${rest}` : url;
}
