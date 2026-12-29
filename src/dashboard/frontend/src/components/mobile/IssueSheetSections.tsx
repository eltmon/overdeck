/** Sections of the issue sheet moved out of MobileIssueSheet.tsx to keep it small (PAN-5219 WI-5 to WI-9). */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { DerivedIssueState, DirectoryEntry, IssueWorkspaceResponse } from '@overdeck/contracts';
import { useState } from 'react';

import { ChatMarkdown } from '../chat/ChatMarkdown';
import { PhoneStatus, type PhoneStatusKind } from './PhoneAppearance';
import { openOwnerTabs, useOwnerTabs } from './browser/MobileBrowserEntry';
import { openBrowserTab } from './browser/mobileBrowserApi';
import { mobileBrowserPath, mobileTimelapsePath, navigateMobilePath } from './mobileNavigation';
import { useIssueHomes } from '../../lib/issueHomes';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY, projectKeyForIssue } from './mobileProjects';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { FORGE_READ_SPACING_MS, useForgeRefresh } from '../../lib/forgeRead';
import type { Agent } from '../../types';
import type { IssueCheckRunsResponse, IssueCostData } from '../CommandDeck/ZoneCOverviewTabs/queries';
import {
  checksText,
  DIRECTORY_STATE_LABELS,
  headlineCost,
  isCheckRunsResponse,
  isIssueCostData,
  isLiveDirectoryResponse,
  pickIssueAgent,
  prStateLabel,
  REVIEW_LABELS,
  shouldCollapseDescription,
  stageCostLine,
} from './issueSheetData';

const LINK_CLASS = 'inline-flex min-h-touch min-w-touch items-center underline';

async function fetchCheckRuns(issueId: string): Promise<IssueCheckRunsResponse> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/check-runs`);
  if (!res.ok) throw new Error(`check-runs read failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!isCheckRunsResponse(body)) throw new Error('check-runs read returned a malformed body');
  return body;
}

export function PrChecksSection({ issueId, derived }: { issueId: string; derived: DerivedIssueState | undefined }) {
  const queryKey = ['mobile-issue-check-runs', issueId];
  useForgeRefresh(issueId, queryKey);
  const query = useQuery({
    queryKey,
    queryFn: () => fetchCheckRuns(issueId),
    staleTime: FORGE_READ_SPACING_MS,
    retry: false,
  });
  const checkRuns = query.isSuccess ? query.data : null;
  const derivedPr = derived?.pr;
  const prUrl = derivedPr?.url ?? checkRuns?.pr?.url ?? null;
  const prNumber = derivedPr?.number ?? checkRuns?.pr?.number ?? null;
  if (prUrl === null || prNumber === null) {
    return (
      <div>
        <dt className="text-xs text-muted-foreground">Pull request</dt>
        <dd className="break-words text-sm">{query.isSuccess ? 'No pull request' : query.isError ? 'Not known' : 'Loading…'}</dd>
      </div>
    );
  }
  const state = prStateLabel(derived);
  const review = derivedPr ? REVIEW_LABELS[derivedPr.reviewState] : null;
  const checks = checksText(checkRuns, derivedPr);
  return (
    <>
      <div>
        <dt className="text-xs text-muted-foreground">Pull request</dt>
        <dd className="break-words text-sm">
          <a href={prUrl} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            #{prNumber}
          </a>
          {state && ` · ${state}`}
          {review && ` · ${review}`}
        </dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Checks</dt>
        <dd className="break-words text-sm">
          {checks.href ? <a href={checks.href} target="_blank" rel="noreferrer" className={LINK_CLASS}>{checks.text}</a> : checks.text}
        </dd>
      </div>
    </>
  );
}

async function fetchIssueCosts(issueId: string): Promise<IssueCostData> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/costs`);
  if (!res.ok) throw new Error(`issue costs read failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!isIssueCostData(body)) throw new Error('issue costs read returned a malformed body');
  return body;
}

export function CostSection({ issueId }: { issueId: string }) {
  const { formatCost, display } = useMoneyFormat();
  const query = useQuery({
    queryKey: ['mobile-issue-costs', issueId],
    queryFn: () => fetchIssueCosts(issueId),
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? false : 30_000),
  });
  // Check isError first: a failed refetch leaves react-query's last-good `data`
  // in place, and NFR-2 wants that error to replace it with "Cost not available",
  // not keep showing the stale figure.
  const headline = query.isError
    ? 'Cost not available'
    : query.data
      ? headlineCost(query.data) === 0 ? 'No spend recorded' : formatCost(headlineCost(query.data))
      : 'Loading…';
  const stageLine = !query.isError && query.data ? stageCostLine(query.data.byStage, display) : null;
  return (
    <div>
      <dt className="text-xs text-muted-foreground">Cost</dt>
      <dd className="break-words text-sm">
        {headline}
        {stageLine && (
          <>
            <br />
            <span className="text-xs text-muted-foreground">{stageLine}</span>
          </>
        )}
      </dd>
    </div>
  );
}

async function fetchLiveDirectory(): Promise<DirectoryEntry[]> {
  const res = await fetch('/api/agent-directory?scope=live');
  if (!res.ok) throw new Error(`agent directory read failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!isLiveDirectoryResponse(body)) throw new Error('agent directory read returned a malformed body');
  return body.entries;
}

/** The agent states that carry a color; the others stay plain text. */
const AGENT_STATUS: Readonly<Record<string, PhoneStatusKind>> = {
  [DIRECTORY_STATE_LABELS.working]: 'running',
  [DIRECTORY_STATE_LABELS.blocked]: 'waiting',
  [DIRECTORY_STATE_LABELS.done]: 'completed',
};

export function AgentRow({ issueId, storeAgents }: { issueId: string; storeAgents: readonly Agent[] }) {
  const query = useQuery({
    queryKey: ['mobile-issue-agents-live'],
    queryFn: fetchLiveDirectory,
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? false : 15_000),
  });
  const picked = pickIssueAgent(issueId, query.isSuccess ? query.data : null, storeAgents, Date.now());
  if (!picked) {
    return (
      <div>
        <dt className="text-xs text-muted-foreground">Agent</dt>
        <dd className="break-words text-sm">No agent</dd>
      </div>
    );
  }
  const kind = AGENT_STATUS[picked.status];
  const activeSuffix = picked.lastActivityAt ? ` · active ${formatRelativeTime(picked.lastActivityAt, new Date())}` : '';
  const moreSuffix = picked.more > 0 ? ` (+${picked.more} more)` : '';
  return (
    <div>
      <dt className="text-xs text-muted-foreground">Agent</dt>
      <dd className="break-words text-sm">
        {picked.summary}
        {moreSuffix}
        <br />
        <span className="text-muted-foreground">
          {kind ? <PhoneStatus status={kind}>{picked.status}</PhoneStatus> : picked.status}
          {activeSuffix}
        </span>
      </dd>
    </div>
  );
}

export function SheetHeader({ issueId, onBack }: { issueId: string; onBack: () => void }) {
  return (
    <div className="flex min-h-touch items-center gap-3 border-b border-border pt-[env(safe-area-inset-top)]">
      <button type="button" onClick={onBack} className="min-h-touch min-w-touch text-sm text-foreground">
        Back
      </button>
      <span className="font-mono text-xs text-muted-foreground">{issueId}</span>
    </div>
  );
}

export function WhatHappened({ line }: { line: string }) {
  return (
    <p data-testid="mobile-issue-event" className="mt-3 break-words text-sm">
      <span className="block text-xs text-muted-foreground">What happened</span>
      {line}
    </p>
  );
}

/** `partial`: the text is a cached prefix (PAN-6446) and the full read has not landed. */
export function DescriptionSection({ text, available, partial = false }: { text: string; available: boolean; partial?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  let body: string;
  if (!available) body = 'Description not available.';
  else if (!text.trim()) body = 'No description.';
  else body = text;
  const collapsible = available && body === text && shouldCollapseDescription(text);
  const collapsed = collapsible && !expanded;
  return (
    <div>
      <dt className="text-xs text-muted-foreground">Description</dt>
      <dd className="break-words text-sm">
        {body === text ? (
          <div data-testid="mobile-issue-description" data-collapsed={collapsed} className={collapsed ? 'max-h-24 overflow-hidden' : undefined}>
            <ChatMarkdown text={text} cwd={undefined} />
          </div>
        ) : body}
        {partial && body === text && (
          <p data-testid="mobile-issue-description-partial" className="mt-1 text-xs text-muted-foreground">
            Showing the start of the description. The rest loads once the dashboard is connected.
          </p>
        )}
        {collapsible && (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className="mt-1 min-h-touch min-w-touch text-xs text-foreground underline"
          >
            {collapsed ? 'Show more' : 'Show less'}
          </button>
        )}
      </dd>
    </div>
  );
}

/**
 * PAN-6051 D-4 (3): the issue's browser tabs. "N tabs" opens `/m/browser?issue=<id>`; with none,
 * "Open one" opens a new issue tab and shows it.
 */
export function BrowserSection({ issueId }: { issueId: string }) {
  const owner = { kind: 'issue', issueId } as const;
  const tabs = useOwnerTabs(owner);
  const open = useMutation({
    mutationFn: () => openBrowserTab({ owner }),
    onSuccess: (tab) => navigateMobilePath(mobileBrowserPath(tab.tabId)),
  });
  const count = tabs.data?.length ?? 0;
  return (
    <div>
      <dt className="text-xs text-muted-foreground">Browser</dt>
      <dd className="break-words text-sm">
        {tabs.isError ? (
          'Not available'
        ) : count > 0 ? (
          <button type="button" onClick={() => openOwnerTabs(owner)} className={LINK_CLASS}>
            {count} {count === 1 ? 'tab' : 'tabs'}
          </button>
        ) : tabs.isSuccess ? (
          <>
            No tabs.{' '}
            <button type="button" disabled={open.isPending} onClick={() => open.mutate()} className={LINK_CLASS}>
              Open one
            </button>
            {open.isError && <span className="block text-xs text-phone-danger">{open.error.message}</span>}
          </>
        ) : (
          'Loading…'
        )}
      </dd>
    </div>
  );
}


async function fetchIssueWorkspace(issueId: string): Promise<IssueWorkspaceResponse> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/workspace`);
  if (!res.ok) throw new Error(`issue workspace read failed: ${res.status}`);
  const body: unknown = await res.json();
  if (!body || typeof body !== 'object' || !('workspace' in body)) throw new Error('issue workspace read returned a malformed body');
  return body as IssueWorkspaceResponse;
}

/**
 * PAN-6709 D6: links to the codebase timelapse of the issue's workspace (a git
 * workspace registry row) and of its project (the issue prefix's project).
 */
export function TimelapseSection({ issueId }: { issueId: string }) {
  const workspaceQuery = useQuery({
    queryKey: ['mobile-issue-workspace', issueId],
    queryFn: () => fetchIssueWorkspace(issueId),
    retry: false,
  });
  const projectsQuery = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });
  const workspace = workspaceQuery.data?.workspace?.isGitRepository ? workspaceQuery.data.workspace : null;
  const projects = projectsQuery.data ?? [];
  const homes = useIssueHomes(projects);
  const projectKey = projectKeyForIssue(issueId, projects, homes);
  const project = projectKey ? projects.find((p) => p.key === projectKey) : undefined;
  const loading = workspaceQuery.isLoading || projectsQuery.isLoading;
  return (
    <div>
      <dt className="text-xs text-muted-foreground">Timelapse</dt>
      <dd className="flex flex-wrap items-center gap-x-4 break-words text-sm">
        {workspace || projectKey ? (
          <>
            {workspace && (
              <button
                type="button"
                onClick={() => navigateMobilePath(mobileTimelapsePath({ kind: 'workspace', workspaceId: workspace.id }, issueId))}
                className={LINK_CLASS}
              >
                Workspace
              </button>
            )}
            {projectKey && (
              <button
                type="button"
                onClick={() => navigateMobilePath(mobileTimelapsePath({ kind: 'project', projectKey }, issueId))}
                className={LINK_CLASS}
              >
                {project?.name ?? projectKey}
              </button>
            )}
          </>
        ) : loading ? (
          'Loading…'
        ) : (
          'Not available'
        )}
      </dd>
    </div>
  );
}
