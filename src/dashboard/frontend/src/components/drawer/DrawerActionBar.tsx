import { IssueActionMenu } from '../IssueActionMenu/IssueActionMenu';
import { useDrawerData } from './useDrawerData';

export default function DrawerActionBar() {
  const { issue } = useDrawerData();
  const issueId = issue?.identifier;

  return (
    // PAN-8026: the header has only the Actions menu; the one next step is on the band under the pipeline strip.
    <div data-component="drawer-action-bar" data-testid="drawer-action-bar" className="flex shrink-0 items-center">
      {issueId ? <IssueActionMenu issueId={issueId} mode="next-step" menuScope="drawer" planAhead /> : null}
    </div>
  );
}
