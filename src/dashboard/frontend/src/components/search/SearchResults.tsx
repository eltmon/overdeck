/** Issue controls and metadata shared by All and Issues in the command palette. */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useSearch, type SearchFilters } from '../../hooks/useSearch';
import type { Issue, IssueSource } from '../../types';
import { isClosedIssue } from '../../lib/pipeline-state';
import type { WordsOf } from '../issue-times/useWordsOf';
import { IssueAnchor, keepFocus } from '../issue-link/IssueAnchor';
import { TrackerIssueLink } from '../issue-link/TrackerIssueLink';
import { GitHubIcon } from '../shared/branding';

const sources = { github: 'GitHub', linear: 'Linear', jira: 'Jira', rally: 'Rally', gitlab: 'GitLab' };

async function fetchIssues(deep: boolean, signal: AbortSignal): Promise<Issue[]> {
  const response = await fetch('/api/issues?cycle=all&includeCompleted=true' + (deep ? '&includeDescriptions=1' : ''), { signal });
  if (!response.ok) throw new Error('Could not read the full issue list');
  return response.json();
}

export function usePaletteIssues(
  query: string, enabled: boolean, scoped: boolean, liveIssues: Issue[],
  branches: ReadonlyMap<string, string>, currentPrefix?: string | null,
) {
  const [filters, setFilters] = useState<SearchFilters>({ sources: new Set(), includeCompleted: true, deepSearch: false });
  const active = scoped ? filters : { sources: new Set<IssueSource>(), includeCompleted: true, deepSearch: false };
  const deep = active.deepSearch;
  const list = useQuery({
    queryKey: deep ? ['issues', 'all', true, 'full-descriptions'] : ['issues', 'all', true],
    queryFn: ({ signal }) => fetchIssues(deep, signal),
    staleTime: deep ? 60_000 : 30_000,
    enabled, retry: false, refetchOnWindowFocus: false,
  });
  // Subscribe to the query above even though useSearch merges all cached lists.
  const loading = enabled && list.isFetching;
  const failed = enabled && list.isError;
  const { results, cachedIssues } = useSearch(query, active, {
    liveIssues: [...liveIssues, ...(list.data ?? [])], branches, debounceMs: 0, minQueryLength: scoped ? 0 : 1, maxResults: Infinity,
  });
  const prefixes = new Set(cachedIssues.map(issue => issue.identifier.match(/^([^-]+)-/)?.[1]?.toUpperCase()).filter(Boolean));
  if (currentPrefix) prefixes.add(currentPrefix);
  const controls = (
    <>
      <select aria-label="Project" value={filters.projectPrefix ?? ''} onChange={e => setFilters({ ...filters, projectPrefix: e.target.value })}>
        <option value="">All projects</option>
        {[...prefixes].sort().map(prefix => <option key={prefix}>{prefix}</option>)}
      </select>
      <select aria-label="Issue state" value={filters.state ?? 'all'} onChange={e => setFilters({ ...filters, state: e.target.value as SearchFilters['state'] })}>
        <option value="all">All issues</option><option value="open">Open</option><option value="closed">Closed</option>
      </select>
      <select aria-label="Tracker" value={[...filters.sources][0] ?? ''} onChange={e => setFilters({
        ...filters, sources: new Set(e.target.value ? [e.target.value as IssueSource] : []),
      })}>
        <option value="">All trackers</option>
        {Object.entries(sources).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <label><input type="checkbox" checked={deep} onChange={e => setFilters({ ...filters, deepSearch: e.target.checked })} /> Search descriptions</label>
    </>
  );
  const filtering = scoped && Boolean(filters.projectPrefix || filters.sources.size || filters.deepSearch ||
    (filters.state && filters.state !== 'all'));
  return { results, controls, filters, filtering, loading, failed, prefix: active.projectPrefix };
}

/**
 * A text of a result that opens an issue, as a link to it (PAN-8072). The search field keeps the focus and Enter belongs
 * to the list, so the link is no tab stop.
 */
export function SearchIssueLink({ issueId, onOpen, children }: { issueId: string; onOpen: () => void; children?: ReactNode }) {
  return <IssueAnchor issueId={issueId} onOpen={onOpen} onMouseDown={keepFocus} tabIndex={-1}>{children}</IssueAnchor>;
}

export function SearchIssueMeta({ issue, wordsOf, branch, onOpen }: { issue: Issue; wordsOf: WordsOf; branch?: string; onOpen: () => void }) {
  const words = wordsOf(issue.identifier, isClosedIssue(issue) ? 'closed' : undefined);
  return (
    <>
      <span><SearchIssueLink issueId={issue.identifier} onOpen={onOpen} /></span>
      <span data-testid="search-issue-state">{words.text}</span>
      {issue.project && <span>{issue.project.name}</span>}
      {branch && <span>{branch}</span>}
      {issue.priority > 0 && <span>Priority {issue.priority}</span>}
      {issue.labels?.length > 0 && <span title={issue.labels.join(', ')}>{issue.labels.slice(0, 3).join(', ')}{issue.labels.length > 3 && ' +'+(issue.labels.length - 3)}</span>}
    </>
  );
}

export function SearchTrackerLink({ issue }: { issue: Issue }) {
  const text = issue.source ? sources[issue.source] : 'Tracker';
  return (
    <TrackerIssueLink href={issue.url} title="Open in tracker" aria-label={`${text}: open ${issue.identifier} in tracker`}
      onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation(); }}>
      {issue.source === 'github' && <GitHubIcon className="size-3" aria-hidden="true" />}
      <span>{text}</span>
      <ExternalLink size={14} aria-hidden />
    </TrackerIssueLink>
  );
}
