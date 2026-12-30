/**
 * PAN-8029: the repositories of an issue, the home first, and whether there are
 * several. The issue view shows its tab "Repositories" by `state`.
 */
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { homeOnlyMembers } from '../workspace/ticketWorkspaceText';
import { useIssueMembers } from './AddMemberRepository';
import type { RepositoriesState } from './issueTabs';
import type { MemberChangesResponse, MemberChangesRow } from './MemberChanges';

export interface IssueRepositories {
  state: RepositoriesState;
  members: MemberChangesRow[];
  response: MemberChangesResponse;
  /** Asks the server now. */
  refetch: () => void;
}

export function useIssueRepositories(issueId: string): IssueRepositories {
  const { data, errorUpdateCount, refetch } = useIssueMembers(issueId);
  const derived = useDerivedIssueState(issueId);
  const workspacePath = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, issueId)?.workspacePath);
  const response: MemberChangesResponse = data ?? { issueId, home: null };
  const listed = [...(response.members ?? [])].sort((a, b) => Number(b.isHome) - Number(a.isHome));
  // An ordinary issue has no membership record: its one row is its own branch and pull request.
  const members = listed.length > 0 ? listed : homeOnlyMembers({
    home: response.home ?? null,
    branch: derived?.branch?.name ?? `feature/${issueId.toLowerCase()}`,
    targetBranch: 'main',
    ...(workspacePath ? { path: workspacePath } : {}),
    pr: derived?.pr ?? null,
  });
  // Not `isPending`: React Query sets it again for every new try.
  const state = data === undefined ? (errorUpdateCount > 0 ? 'failed' : 'loading') : data === null ? 'unreadable' : listed.length > 1 ? 'several' : 'one';
  return { state, members, response, refetch: () => void refetch() };
}
