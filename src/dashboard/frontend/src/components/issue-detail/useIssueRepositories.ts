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
}

export function useIssueRepositories(issueId: string): IssueRepositories {
  const { data, isPending } = useIssueMembers(issueId);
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
  // A first read that failed for another reason than a damaged record says nothing about several repositories.
  const state = isPending ? 'loading' : data === null ? 'unreadable' : listed.length > 1 ? 'several' : 'one';
  return { state, members, response };
}
