/**
 * A link inside the app (PAN-7871): a real `<a href>`, so the browser can open
 * it in a new tab, copy it and focus it. A plain left click changes the URL
 * without a page load; every other click is the browser's.
 */
import type { AnchorHTMLAttributes, MouseEvent } from 'react';

/** Goes to a URL of the app without a page load. */
export function openInApp(href: string): void {
  window.history.pushState({}, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function followInApp(event: MouseEvent<HTMLAnchorElement>, href: string): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  openInApp(href);
}

export function AppLink({ href, children, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'onClick' | 'href'> & { href: string }) {
  return <a {...rest} href={href} onClick={(event) => followInApp(event, href)}>{children}</a>;
}
