import { useState, useEffect } from 'react';
import { Command } from 'cmdk';
import { X, Search } from 'lucide-react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Issue, IssueSource } from '../../types';
import { useSearch, SearchFilters } from '../../hooks/useSearch';
import { GitHubIcon } from '../shared/branding';
import form from '../shared/ModalForm.module.css';
import modal from '../shared/Modal.module.css';
import { SearchResults } from './SearchResults';
import { NoTickets, TicketsBeingRead } from '../tickets-being-read/TicketsBeingRead';

async function fetchIssues(cycle: string, includeCompleted: boolean, includeDescriptions = false): Promise<Issue[]> {
  const params = new URLSearchParams();
  params.set('cycle', cycle);
  if (includeCompleted) params.set('includeCompleted', 'true');
  if (includeDescriptions) params.set('includeDescriptions', '1');
  const res = await fetch(`/api/issues?${params}`);
  if (!res.ok) throw new Error('Failed to fetch issues');
  return res.json();
}

interface SearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectIssue: (issueId: string) => void;
  cycleFilter?: 'current' | 'all' | 'backlog';
  includeCompletedFilter?: boolean;
  /** Issue prefix (e.g. "PAN") of the selected project; enables project scoping (PAN-1593). */
  projectPrefix?: string | null;
}

export function SearchModal({
  isOpen,
  onClose,
  onSelectIssue,
  cycleFilter = 'current',
  includeCompletedFilter = false,
  projectPrefix = null,
}: SearchModalProps) {
  const queryClient = useQueryClient();
  const issuesAreLoading = useIsFetching({ queryKey: ['issues'] }) > 0;
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<SearchFilters>({
    sources: new Set<IssueSource>(),
    includeCompleted: false,
    deepSearch: false,
  });
  // Default to project scope when a project is selected; the user can broaden.
  const [scopeToProject, setScopeToProject] = useState(true);

  const effectiveFilters = {
    ...filters,
    projectPrefix: projectPrefix && scopeToProject ? projectPrefix : null,
  };
  const { groupedResults, isSearching, hasResults, resultCount } = useSearch(
    query,
    effectiveFilters,
    { cycleFilter, includeCompletedFilter }
  );

  // When search opens, ensure completed issues are in the cache so they're searchable
  useEffect(() => {
    if (isOpen) {
      queryClient.prefetchQuery({
        queryKey: ['issues', cycleFilter, true],
        queryFn: () => fetchIssues(cycleFilter, true),
        staleTime: 30_000,
      });
    }
  }, [isOpen, cycleFilter, queryClient]);

  // PAN-6485: full descriptions only when Deep search is on; the default
  // open prefetch stays on the lightweight list payload.
  useEffect(() => {
    if (isOpen && filters.deepSearch) {
      queryClient.prefetchQuery({
        queryKey: ['issues', cycleFilter, true, 'full-descriptions'],
        queryFn: () => fetchIssues(cycleFilter, true, true),
        staleTime: 60_000,
      });
    }
  }, [isOpen, filters.deepSearch, cycleFilter, queryClient]);

  // Reset state when modal closes
  useEffect(() => {
    if (!isOpen) {
      setQuery('');
      setFilters({
        sources: new Set(),
        includeCompleted: false,
        deepSearch: false,
      });
      setScopeToProject(true);
    }
  }, [isOpen]);

  // Handle keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    if (isOpen) {
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }
  }, [isOpen, onClose]);

  const toggleSource = (source: IssueSource) => {
    setFilters((prev) => {
      const newSources = new Set(prev.sources);
      if (newSources.has(source)) {
        newSources.delete(source);
      } else {
        newSources.add(source);
      }
      return { ...prev, sources: newSources };
    });
  };

  const handleSelect = (issueIdentifier: string) => {
    onSelectIssue(issueIdentifier);
    onClose();
  };

  const handleExternalLink = (url: string, e: React.MouseEvent) => {
    e.stopPropagation();
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  if (!isOpen) return null;

  return (
    <div role="dialog" aria-modal="true" aria-label="Search" className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-[var(--overlay-scrim)] backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal */}
      <div className={`${modal.surface} relative w-full max-w-2xl mx-4 max-h-[70vh] overflow-hidden flex flex-col`}>
        <Command className="flex flex-col h-full" shouldFilter={false}>
          {/* Search Input */}
          <div className="chrome-control flex items-center gap-3 px-4 py-3 border-b border-chrome-border bg-chrome">
            <Search className="w-5 h-5 text-muted-foreground shrink-0" />
            <Command.Input
              value={query}
              onValueChange={setQuery}
              placeholder={projectPrefix && scopeToProject ? `Search ${projectPrefix} issues…` : 'Search all issues…'}
              className="min-w-0 flex-1 rounded-md bg-transparent text-foreground placeholder:text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring text-base"
              autoFocus
            />
            <button
              onClick={onClose}
              aria-label="Close search"
              className="p-1 text-muted-foreground hover:text-foreground hover:bg-accent rounded-md focus-visible:ring-2 focus-visible:ring-ring transition-colors shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Filters */}
          <div className="flex items-center gap-3 px-4 py-2 border-b border-border bg-card flex-wrap">
            {/* Scope toggle (PAN-1593) — only when a project is selected. */}
            {projectPrefix && (
              <>
                <div className="flex items-center rounded bg-popover p-0.5 text-xs">
                  <button
                    onClick={() => setScopeToProject(true)}
                    className={`rounded px-2 py-0.5 transition-colors ${scopeToProject ? form.primaryFill : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    {projectPrefix}
                  </button>
                  <button
                    onClick={() => setScopeToProject(false)}
                    className={`rounded px-2 py-0.5 transition-colors ${!scopeToProject ? form.primaryFill : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    All
                  </button>
                </div>
                <div className="w-px h-4 bg-card" />
              </>
            )}

            <span className="text-xs text-muted-foreground">Filters:</span>

            {/* Source toggles */}
            {(['linear', 'github', 'rally', 'jira'] as IssueSource[]).map((source) => (
              <button
                key={source}
                onClick={() => toggleSource(source)}
                className={`px-2 py-1 text-xs rounded transition-colors ${
                  filters.sources.size === 0 || filters.sources.has(source)
                    ? form.primaryFill
                    : 'bg-popover text-muted-foreground hover:text-foreground'
                }`}
              >
                {source === 'github' && <GitHubIcon className="w-3 h-3 inline mr-1" aria-hidden="true" />}
                {source.charAt(0).toUpperCase() + source.slice(1)}
              </button>
            ))}

            <div className="w-px h-4 bg-card" />

            {/* Include completed toggle */}
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={filters.includeCompleted}
                onChange={(e) =>
                  setFilters((prev) => ({ ...prev, includeCompleted: e.target.checked }))
                }
                className="w-3 h-3 rounded border-border bg-popover text-primary focus:ring-primary"
              />
              <span className="text-xs text-muted-foreground">Show completed</span>
            </label>

            {/* Deep search toggle */}
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={filters.deepSearch}
                onChange={(e) =>
                  setFilters((prev) => ({ ...prev, deepSearch: e.target.checked }))
                }
                className="w-3 h-3 rounded border-border bg-popover text-primary focus:ring-primary"
              />
              <span className="text-xs text-muted-foreground">Deep search</span>
            </label>
            <TicketsBeingRead prefix={projectPrefix && scopeToProject ? projectPrefix : null} className="ml-auto" />
          </div>

          {/* Results */}
          <Command.List className="flex-1 overflow-y-auto">
            {query.length > 0 && query.length < 2 && (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                Type at least 2 characters to search
              </div>
            )}

            {query.length >= 2 && (isSearching || issuesAreLoading) && (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                Searching...
              </div>
            )}

            {query.length >= 2 && !isSearching && !issuesAreLoading && !hasResults && (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                <NoTickets prefix={projectPrefix && scopeToProject ? projectPrefix : null}>No issues found</NoTickets>
              </div>
            )}

            {query.length >= 2 && !isSearching && !issuesAreLoading && hasResults && (
              <SearchResults
                groupedResults={groupedResults}
                onSelect={handleSelect}
                onExternalLink={handleExternalLink}
              />
            )}
          </Command.List>

          {/* Footer */}
          {resultCount > 0 && (
            <div className="px-4 py-2 border-t border-border bg-card text-xs text-muted-foreground flex items-center justify-between">
              <span>{resultCount} result{resultCount !== 1 ? 's' : ''}</span>
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1">
                  <kbd className="px-1.5 py-0.5 bg-popover rounded text-xs">↑</kbd>
                  <kbd className="px-1.5 py-0.5 bg-popover rounded text-xs">↓</kbd>
                  navigate
                </span>
                <span className="flex items-center gap-1">
                  <kbd className="px-1.5 py-0.5 bg-popover rounded text-xs">Enter</kbd>
                  select
                </span>
                <span className="flex items-center gap-1">
                  <kbd className="px-1.5 py-0.5 bg-popover rounded text-xs">Esc</kbd>
                  close
                </span>
              </div>
            </div>
          )}
        </Command>
      </div>
    </div>
  );
}
