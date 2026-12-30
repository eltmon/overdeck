import type { HTMLAttributes, ReactNode } from 'react';
import type { IssueViewDensity } from './inventory';

interface IssueViewProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  issueId: string;
  density: IssueViewDensity;
  children: ReactNode;
}

/**
 * Shared semantic boundary for the three progressive issue-view densities.
 * Shells retain routing and interaction glue; this component owns density
 * membership and the cross-density policy controls.
 *
 * PAN-5244: `IssueView` renders no start surface of its own. At console
 * density (the drawer) the start and resume surface is the Conversation tab's
 * (`DrawerAgentSession`, conversation-header layout); the row of the
 * left column (rail density) has none; at cockpit density (the Stage tab)
 * the start surface is the Conversation tab's, the same as the drawer.
 */
export function IssueView({ issueId: _issueId, density, children, ...rootProps }: IssueViewProps) {
  const dataComponent = (rootProps as Record<string, unknown>)['data-component'];
  return (
    <div {...rootProps} data-component={typeof dataComponent === 'string' ? dataComponent : 'issue-view'} data-density={density}>
      {children}
    </div>
  );
}

export function IssueViewFullscreenButton({
  onClick,
  className,
  ariaLabel = 'Expand issue full screen',
}: {
  onClick: () => void;
  className?: string;
  ariaLabel?: string;
}) {
  return <button type="button" className={className} aria-label={ariaLabel} title={ariaLabel} onClick={(event) => { event.stopPropagation(); onClick(); }}>⛶</button>;
}
