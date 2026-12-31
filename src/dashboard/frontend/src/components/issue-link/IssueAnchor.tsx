import type { ComponentProps, KeyboardEvent, MouseEvent } from 'react';

import { isPlainClick, issueAddress, openIssueFromClick, type IssueTarget } from '../../lib/openIssue';

export interface IssueAnchorProps extends IssueTarget, Omit<ComponentProps<'a'>, 'href' | 'onClick'> {
  issueId: string;
  /** In place of the drawer: what a plain click does here. */
  onOpen?: () => void;
}

/**
 * The one link to an issue (PAN-8072). A plain click opens the drawer over the current page; every other click is the
 * browser's, for example Ctrl or middle click for a new tab. No click reaches a row around it. It sets no class, because `cn`
 * does not merge classes and a default would fight the caller's.
 */
export function IssueAnchor({ issueId, tab, agentId, trackerUrl, onOpen, onKeyDown, children, ...rest }: IssueAnchorProps) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (!isPlainClick(event)) return;
    event.preventDefault();
    if (onOpen) onOpen();
    else openIssueFromClick(issueId, { tab, agentId, trackerUrl });
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    onKeyDown?.(event);
    if (event.key !== 'Enter' && event.key !== ' ') return;
    // The Board and the pipeline list listen on `document` and would prevent the click that Enter makes.
    event.stopPropagation();
    if (event.key === 'Enter') return;
    // A link does not answer Space, but the buttons that stood in these places did.
    event.preventDefault();
    if (!event.repeat) event.currentTarget.click();
  };
  return (
    <a
      // A link's own drag would replace the drag of the card around it.
      draggable={false}
      {...rest}
      href={issueAddress(issueId, { tab, agentId })}
      // A pane window leaves this link to its own click (`paneWindows/pathForwarder.ts`).
      data-issue-link=""
      onClick={onClick}
      onKeyDown={handleKeyDown}
    >
      {children ?? issueId}
    </a>
  );
}

/** For `onMouseDown` of a link in a search list: the search field keeps the focus, so typing, the arrows and Enter still belong to the list. */
export function keepFocus(event: MouseEvent): void {
  event.preventDefault();
}

/** For `onContextMenu` of a number: the row menu does not open, so the browser's does. */
export function keepBrowserMenu(event: MouseEvent): void {
  event.stopPropagation();
}
