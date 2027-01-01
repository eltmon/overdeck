/**
 * Every /api/orders* route is project-scoped through ?project=<key>, so the
 * Order Book page can only read and write one project's books at a time. Once a
 * project is resolved, every fetch the page and its rails make must carry the
 * same key — a scoped read paired with an unscoped mutation would land in two
 * different state roots (PAN-3427).
 */
export function withProject(url: string, projectKey: string | null | undefined): string {
  if (!projectKey) return url;
  return `${url}${url.includes('?') ? '&' : '?'}project=${encodeURIComponent(projectKey)}`;
}

/** The address of Order books, a part of Backlog (PAN-8038). */
export const ORDER_BOOKS_PATH = '/backlog/orders';

/** The link to Order books, for one project and one of its books. */
export function orderBooksHref({ project, book }: { project?: string | null; book?: string | null }): string {
  const query = [['project', project], ['book', book]]
    .flatMap(([name, value]) => (value ? [`${name}=${encodeURIComponent(value)}`] : []))
    .join('&');
  return query ? `${ORDER_BOOKS_PATH}?${query}` : ORDER_BOOKS_PATH;
}
