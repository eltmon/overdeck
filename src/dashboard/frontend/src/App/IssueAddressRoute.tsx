/**
 * The address of an issue, `/issues/<ID>`: a page load, Back and Forward (PAN-8027). It stands around the routed page.
 *
 * - The project of the issue is known: the full page opens, the tab of the issue in its project's deck. It replaces the
 *   address, so Back leaves the dashboard and does not open it again.
 * - The issue belongs to no project: the drawer opens over the last surface.
 * - The project list is not read, or its read failed (PAN-8168): the line "Opening <ID>…" stands in the place of the
 *   page. After `OPENING_LIMIT_MS` the drawer opens with what is known, and it stays when the list arrives later.
 *
 * The page that was open last is not mounted meanwhile, because it would take the focus and the shortcuts and send its
 * requests. A person who goes to another page during the wait stays there.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { OpeningIssue } from '../components/issue-link/OpeningIssue';
import { useOpenFullPage } from '../components/issue-link/useOpenFullPage';
import { useIssueProject, type IssueProjectState } from '../components/issue-view/useIssueProject';
import { withDeckHistoryMode } from '../lib/deckHistory';
import { issueOfAddress } from '../lib/openIssue';
import { preloadIssueDrawer } from './LazyHosts';
import { getIssueAddress } from './routes';

export const OPENING_LIMIT_MS = 5_000;
/** `pushState` sends no event, so the wait looks at the address itself. */
const ADDRESS_LOOK_MS = 100;

interface AddressHandlers {
  /** Opens the drawer over the last surface. */
  onNoProject: (issueId: string) => void;
  /** The address is answered, or the person left it. */
  onDone: () => void;
}

export function IssueAddressRoute({ issueId, onNoProject, onDone, children }: AddressHandlers & {
  /** Null when no address of an issue waits. */
  issueId: string | null;
  children: ReactNode;
}) {
  const { state } = useIssueProject(issueId);
  // The list arrives one render before the full page opens. The line stays until then, or the last page would mount.
  const [showsLine, setShowsLine] = useState(false);
  const lineNow = issueId !== null && (showsLine || state === 'reading' || state === 'failed');
  if (lineNow !== showsLine) setShowsLine(lineNow);
  // `children` keep their place in the tree, so that Back to an address with a known project does not mount the page anew.
  return (
    <>
      {issueId !== null && <OpenAddress issueId={issueId} state={state} onNoProject={onNoProject} onDone={onDone} />}
      {lineNow ? <OpeningIssue issueId={issueId} takeFocus /> : children}
    </>
  );
}

function OpenAddress({ issueId, state, onNoProject, onDone }: AddressHandlers & { issueId: string; state: IssueProjectState }) {
  const openFullPage = useOpenFullPage(issueId);
  const waits = !openFullPage && state !== 'none';

  useEffect(() => {
    if (waits) return;
    // Else the person went to another page while the projects were read.
    if (getIssueAddress() === issueId) {
      if (openFullPage) {
        const target = issueOfAddress(window.location.pathname + window.location.search);
        withDeckHistoryMode('replace', () => openFullPage({ tab: target?.tab, agentId: target?.agentId }));
      } else {
        onNoProject(issueId);
      }
    }
    onDone();
  }, [waits, issueId, openFullPage, onNoProject, onDone]);

  // Not on `openFullPage`, which is another function at each render: the 5 seconds would start again.
  useEffect(() => {
    if (!waits) return;
    preloadIssueDrawer();
    const limit = setTimeout(() => {
      if (getIssueAddress() === issueId) onNoProject(issueId);
      onDone();
    }, OPENING_LIMIT_MS);
    const look = setInterval(() => {
      if (getIssueAddress() !== issueId) onDone();
    }, ADDRESS_LOOK_MS);
    return () => {
      clearTimeout(limit);
      clearInterval(look);
    };
  }, [waits, issueId, onNoProject, onDone]);

  return null;
}
