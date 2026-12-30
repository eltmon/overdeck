import { useState, useMemo, useEffect, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { compareIssueIds } from '@overdeck/contracts';
import { Issue, IssueSource } from '../types';

export interface SearchFilters {
  sources: Set<IssueSource>;
  includeCompleted: boolean;
  deepSearch: boolean;
  /** When set, restrict results to issues with this identifier prefix (PAN-1593). */
  projectPrefix?: string | null;
}

export interface SearchResult {
  issue: Issue;
  score: number;
  matchType: 'identifier' | 'title' | 'description';
}

export interface UseSearchOptions {
  cycleFilter?: 'current' | 'all' | 'backlog';
  includeCompletedFilter?: boolean;
  minQueryLength?: number;
  maxResults?: number;
  debounceMs?: number;
}

const ISSUE_LISTS = ['issues'];

/**
 * The issues of every cached list, so completed issues are findable even if the kanban isn't showing them.
 * PAN-6485: a full-description row (Deep search fetch) replaces the truncated list row for the same identifier.
 */
function readCachedIssues(queryClient: QueryClient, _updates: number): Issue[] {
  const byId = new Map<string, Issue>();
  for (const [, issues] of queryClient.getQueriesData<Issue[]>({ queryKey: ISSUE_LISTS })) {
    if (!issues) continue;
    for (const issue of issues) {
      const existing = byId.get(issue.identifier);
      if (!existing || (existing.descriptionTruncated && !issue.descriptionTruncated)) {
        byId.set(issue.identifier, issue);
      }
    }
  }
  return [...byId.values()];
}

export function useSearch(query: string, filters: SearchFilters, options: UseSearchOptions = {}) {
  const {
    minQueryLength = 2,
    maxResults = 20,
    debounceMs = 150,
  } = options;

  const queryClient = useQueryClient();
  const [debouncedQuery, setDebouncedQuery] = useState(query);

  // Debounce the search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, debounceMs);

    return () => clearTimeout(timer);
  }, [query, debounceMs]);

  // The compiler keeps what a render reads until an argument changes, so the count of updates is one: without it the
  // first search after a page load kept the empty cache from before the list came (PAN-8072).
  const updates = useSyncExternalStore(
    (onChange) => queryClient.getQueryCache().subscribe(onChange),
    () => queryClient.getQueryCache().findAll({ queryKey: ISSUE_LISTS }).reduce((sum, { state }) => sum + state.dataUpdateCount, 0),
  );
  const cachedIssues = readCachedIssues(queryClient, updates);

  // Search and score results
  const results = useMemo(() => {
    // Don't search if query is too short
    if (!debouncedQuery || debouncedQuery.trim().length < minQueryLength) {
      return [];
    }

    // Don't search if no cached issues
    if (!cachedIssues || cachedIssues.length === 0) {
      return [];
    }

    const searchTerm = debouncedQuery.toLowerCase().trim();
    const scored: SearchResult[] = [];

    for (const issue of cachedIssues) {
      // Apply source filter
      if (filters.sources.size > 0 && issue.source && !filters.sources.has(issue.source)) {
        continue;
      }

      // Apply project scope (PAN-1593) — issue prefix (PAN/MIN/…) must match.
      if (filters.projectPrefix) {
        const prefix = issue.identifier.split('-')[0]?.toUpperCase();
        if (prefix !== filters.projectPrefix) continue;
      }

      // Always search completed issues — if they're visible on the board,
      // they should be findable via search

      let score = 0;
      let matchType: 'identifier' | 'title' | 'description' | null = null;

      // Check identifier
      const identifier = issue.identifier.toLowerCase();
      if (identifier === searchTerm) {
        score = 100;
        matchType = 'identifier';
      } else if (identifier.startsWith(searchTerm)) {
        score = 80;
        matchType = 'identifier';
      } else if (identifier.includes(searchTerm)) {
        score = 60;
        matchType = 'identifier';
      }

      // Check title
      const title = issue.title.toLowerCase();
      if (title.includes(searchTerm)) {
        const titleScore = title.startsWith(searchTerm) ? 70 : 50;
        if (titleScore > score) {
          score = titleScore;
          matchType = 'title';
        }
      }

      // Check description (if deep search is enabled)
      if (filters.deepSearch && issue.description) {
        const description = issue.description.toLowerCase();
        if (description.includes(searchTerm)) {
          const descScore = 20;
          if (descScore > score) {
            score = descScore;
            matchType = 'description';
          }
        }
      }

      // Add to results if we found a match
      if (score > 0 && matchType) {
        scored.push({ issue, score, matchType });
      }
    }

    // Sort by score (highest first), then by identifier
    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return compareIssueIds(a.issue.identifier, b.issue.identifier);
    });

    // Limit results
    return scored.slice(0, maxResults);
  }, [debouncedQuery, cachedIssues, filters, minQueryLength, maxResults]);

  // Group results by source
  const groupedResults = useMemo(() => {
    const groups: Record<string, SearchResult[]> = {};

    for (const result of results) {
      const source = result.issue.source || 'unknown';
      if (!groups[source]) {
        groups[source] = [];
      }
      groups[source].push(result);
    }

    return groups;
  }, [results]);

  return {
    results,
    groupedResults,
    // Keep the loading state active until the debounced query catches up.
    // Without trimming here, typing whitespace could briefly publish an empty
    // result set as final while the next meaningful query was still pending.
    isSearching: query.trim() !== debouncedQuery.trim(),
    hasResults: results.length > 0,
    resultCount: results.length,
  };
}
