import { IssueNextStep } from '../issue-view/IssueNextStep';
import { useDrawerData } from './useDrawerData';

export default function DrawerActionBar() {
  const { issue } = useDrawerData();
  const issueId = issue?.identifier;

  return (
    // PAN-6327: the drawer header shows the next step and the Actions menu
    // (IssueNextStep). Merge is a registry entry (PAN-2908), so it appears here
    // as the filled next step once the issue is ready to merge.
    <div data-component="drawer-action-bar" data-testid="drawer-action-bar" className="flex shrink-0 items-center">
      {issueId ? <IssueNextStep issueId={issueId} /> : null}
    </div>
  );
}
