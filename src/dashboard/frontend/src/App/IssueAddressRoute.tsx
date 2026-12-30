/**
 * A page load of `/issues/<ID>` opens the full page: the tab of the issue in its project's deck (PAN-8027).
 *
 * App mounts it only while that address waits for its project. On a cold load the project list is not read yet, and
 * "not read" is not "no project". It replaces the address, so Back leaves the dashboard and does not open it again.
 */
import { useEffect } from 'react';

import { useOpenFullPage } from '../components/issue-link/useOpenFullPage';
import { withDeckHistoryMode } from '../lib/deckHistory';
import { issueOfAddress } from '../lib/openIssue';
import { useProjectResolver } from '../lib/selectors/projectOf';

export function IssueAddressRoute({ issueId, onNoProject, onDone }: {
  issueId: string;
  onNoProject: (issueId: string) => void;
  onDone: () => void;
}) {
  const { settled } = useProjectResolver();
  const openFullPage = useOpenFullPage(issueId);
  useEffect(() => {
    const target = issueOfAddress(window.location.pathname + window.location.search);
    if (target?.issueId === issueId) {
      if (openFullPage) withDeckHistoryMode('replace', () => openFullPage({ tab: target.tab, agentId: target.agentId }));
      else if (settled) onNoProject(issueId);
      else return;
    }
    // Else the person went to another page while the projects were read.
    onDone();
  }, [issueId, openFullPage, settled, onNoProject, onDone]);
  return null;
}
