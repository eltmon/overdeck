/**
 * PAN-8168: what is known about the project of an issue, for the address of the issue, the drawer and the top band.
 *
 * - `known`: the issue has a project.
 * - `none`: the projects are read, and the issue belongs to none of them.
 * - `reading`: the project list, or the homes of a prefix that projects share, is not read yet.
 * - `failed`: an attempt to read one of the two failed. It lasts until the data arrives, also through a new read.
 *
 * It asks for nothing that the page does not read already, and it polls nothing itself.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { homeOfIssue, ISSUE_HOMES_QUERY_KEY, useIssueHomesRead } from '../../lib/issueHomes';
import { refetchRecoveringQueries } from '../../lib/queryRecovery';
import { NO_READ_ON_MOUNT_AFTER_FAILURE, readFailed } from '../../lib/readAgain';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import type { IssueRecordStatus } from './useIssueRecord';

export type IssueProjectState = 'known' | 'none' | 'reading' | 'failed';

export function useIssueProject(issueId: string | null): {
  state: IssueProjectState;
  /** A first attempt is on its way, not the pause between two attempts. */
  asking: boolean;
  /** Sends a new request at once, also during the pause between two attempts. */
  readAgain: () => void;
} {
  const queryClient = useQueryClient();
  const { data, isFetching, failureCount, errorUpdateCount } = useQuery({
    queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, ...NO_READ_ON_MOUNT_AFTER_FAILURE,
  });
  const projects = Array.isArray(data) ? data : undefined;
  const homes = useIssueHomesRead(projects);

  const stateOf = (id: string): IssueProjectState => {
    if (projects && homeOfIssue(id, projects, homes.homes)) return 'known';
    if (readFailed({ data, failureCount, errorUpdateCount })) return 'failed';
    if (!projects) return 'reading';
    if (homes.failed) return 'failed';
    return homes.settled ? 'none' : 'reading';
  };

  return {
    state: issueId === null ? 'none' : stateOf(issueId),
    asking: (isFetching && failureCount === 0) || homes.asking,
    readAgain: () => {
      // Without a cancel, a read that pauses between two attempts would only be joined, and nothing would be sent.
      void refetchRecoveringQueries(queryClient);
      void queryClient.cancelQueries({ queryKey: ISSUE_HOMES_QUERY_KEY })
        .then(() => queryClient.refetchQueries({ queryKey: ISSUE_HOMES_QUERY_KEY }));
    },
  };
}

/** The status of the tracker's record, as far as it can be trusted: "not found" is a verdict only once the project is known or known to be none. */
export function recordStatusBeside(status: IssueRecordStatus, state: IssueProjectState): IssueRecordStatus {
  if (status !== 'not-found') return status;
  return state === 'reading' ? 'loading' : state === 'failed' ? 'unavailable' : status;
}
