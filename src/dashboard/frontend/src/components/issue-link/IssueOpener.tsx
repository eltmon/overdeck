import { cn } from '../../lib/utils';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueAnchor, type IssueAnchorProps } from './IssueAnchor';

/** The number or the title of an issue in a row that has the hover card itself: a plain click opens the drawer. */
export function IssueNameLink({ className, ...props }: IssueAnchorProps) {
  return <IssueAnchor {...props} className={cn('issue-name hover:underline', className)} />;
}

/**
 * An issue as a link (PAN-8027, PAN-8072): a plain click opens the drawer over the current page, and resting on it
 * shows the hover card. The click does not reach a row around it. In a table put it inside the cell: the hover card
 * adds a `div`.
 */
export function IssueOpener(props: IssueAnchorProps) {
  return <IssuePeek issueId={props.issueId}><IssueNameLink {...props} /></IssuePeek>;
}
