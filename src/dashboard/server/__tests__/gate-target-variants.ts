/**
 * PAN-5687: hostile request targets for the gate-versus-router differential tests. Each
 * variant of a route path is one a client could send to reach (or appear to reach) it.
 */

/** `/api/x/:id/y` → `/api/x/v/y`; a wildcard becomes one segment. */
export const concrete = (path: string) => path.replace(/:[A-Za-z0-9_]+/g, 'v').replace(/\*/g, 'v');

export function variants(path: string): string[] {
  const parts = path.split('/');
  const last = parts.length - 1;
  const withSegment = (i: number, seg: string) => parts.map((p, j) => (j === i ? seg : p)).join('/');
  const out = [
    path, `${path}/`, `${path};x`, `${path};/costs`, `${path};/x/../y`, `${path}?a=1`, `${path}#f`,
    `http://h${path}`, `https://h${path}`, `http://h${path}/../../x`, `//h${path}`,
    path.replace('/', '//'), `${path}/.`, `${path}/..`, `${path}/%2e`, `${path}/%2E%2E`, `${path}%2F..%2Fx`,
    `${path}/x%2F..%2F..`, `${path}/..%252F`, `/x/..${path}`, `/.${path}`, path.toUpperCase(),
  ];
  for (let i = 1; i <= last; i++) {
    out.push(withSegment(i, `${parts[i]};x`), withSegment(i, '%2e'), withSegment(i, '%2E%2E'), withSegment(i, `${parts[i]}%2F..`));
    // The router matches case-insensitively and collapses repeated slashes.
    out.push(withSegment(i, parts[i]!.toUpperCase()), withSegment(i, `${parts[i]}/`), withSegment(i, `/${parts[i]}`));
  }
  return out;
}
