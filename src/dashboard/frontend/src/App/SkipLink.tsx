/**
 * The first Tab stop of a desktop page (PAN-8431 D-11): past the top bar and the lists,
 * straight to the page. It moves the focus itself, because a followed `#main-content`
 * would change the address, which the router and `#active-agent` read.
 */
import type { MouseEvent } from 'react';

export const MAIN_CONTENT_ID = 'main-content';

function skip(event: MouseEvent): void {
  event.preventDefault();
  const content = document.getElementById(MAIN_CONTENT_ID);
  if (!content) return;
  // Only while it has this focus: a lasting tabindex would give a click on empty space the focus
  // too, and typing and the row keys on Home act only while nothing has it.
  content.tabIndex = -1;
  content.addEventListener('blur', () => content.removeAttribute('tabindex'), { once: true });
  content.focus();
}

export function SkipLink() {
  return (
    <a
      href={`#${MAIN_CONTENT_ID}`}
      onClick={skip}
      className="sr-only text-sm font-medium text-foreground outline-none focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[100] focus:rounded-md focus:border focus:border-border focus:bg-popover focus:px-3 focus:py-2 focus:ring-2 focus:ring-ring"
    >
      Skip to content
    </a>
  );
}
