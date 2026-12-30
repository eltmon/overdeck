import { Command } from 'cmdk';
import { ExternalLink, Circle } from 'lucide-react';
import { SearchResult } from '../../hooks/useSearch';
import { IssueAnchor, keepFocus } from '../issue-link/IssueAnchor';
import { useWordsOf } from '../issue-times/useWordsOf';
import { GitHubIcon } from '../shared/branding';

interface SearchResultsProps {
  groupedResults: Record<string, SearchResult[]>;
  onSelect: (issueIdentifier: string) => void;
  onExternalLink: (url: string, e: React.MouseEvent) => void;
}

const SOURCE_LABELS: Record<string, string> = {
  linear: 'Linear',
  github: 'GitHub',
  rally: 'Rally',
  gitlab: 'GitLab',
  jira: 'Jira',
  unknown: 'Unknown',
};

const PRIORITY_COLORS: Record<number, string> = {
  0: 'text-muted-foreground',
  1: 'text-destructive',
  2: 'text-warning',
  3: 'text-warning',
  4: 'text-primary',
};

export function SearchResults({ groupedResults, onSelect, onExternalLink }: SearchResultsProps) {
  const wordsOf = useWordsOf();
  // Preserve tracker headings without letting alphabetical source order bury
  // an exact identifier match below a weaker title/description match.
  const sources = Object.keys(groupedResults).sort((a, b) => {
    const bestA = Math.max(...groupedResults[a].map((result) => result.score));
    const bestB = Math.max(...groupedResults[b].map((result) => result.score));
    return bestB - bestA || a.localeCompare(b);
  });

  return (
    <>
      {sources.map((source) => (
        <Command.Group key={source} heading={SOURCE_LABELS[source] || source}>
          {groupedResults[source].map((result) => {
            const { issue, matchType } = result;
            // The search field keeps the focus and Enter belongs to the list, so the links are no tab stops.
            const link = { issueId: issue.identifier, onOpen: () => onSelect(issue.identifier), onMouseDown: keepFocus, tabIndex: -1 };

            return (
              <Command.Item
                key={issue.id}
                value={issue.identifier}
                onSelect={() => onSelect(issue.identifier)}
                className="px-4 py-3 cursor-pointer hover:bg-popover transition-colors border-b border-border last:border-b-0 aria-selected:bg-popover"
              >
                <div className="flex items-start gap-3">
                  {/* Project color indicator */}
                  {issue.project && (
                    <span
                      className="w-2 h-2 rounded-full shrink-0 mt-1.5"
                      style={{ backgroundColor: issue.project.color || '#6b7280' }}
                      title={issue.project.name}
                    />
                  )}

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {/* Identifier */}
                      <span className="text-sm font-medium text-foreground flex items-center gap-1">
                        {issue.source === 'github' && (
                          <GitHubIcon className="w-3 h-3 text-muted-foreground" aria-hidden="true" />
                        )}
                        <IssueAnchor {...link} className="text-muted-foreground" />
                      </span>

                      <span data-testid="search-issue-state" className="text-xs text-muted-foreground">{wordsOf(issue.identifier).text}</span>

                      {/* Priority indicator */}
                      <span title={`Priority ${issue.priority}`}>
                        <Circle
                          className={`w-2 h-2 fill-current ${
                            PRIORITY_COLORS[issue.priority] || 'text-muted-foreground'
                          }`}
                        />
                      </span>

                      {/* Match type badge */}
                      {matchType && (
                        <span className="text-xs text-muted-foreground">
                          ({matchType} match)
                        </span>
                      )}
                    </div>

                    {/* Title */}
                    <p className="text-sm text-foreground mt-1 line-clamp-2"><IssueAnchor {...link}>{issue.title}</IssueAnchor></p>

                    {/* Labels */}
                    {issue.labels.length > 0 && (
                      <div className="flex items-center gap-2 mt-2">
                        {issue.labels.slice(0, 3).map((label) => (
                          <span
                            key={label}
                            className="text-xs bg-popover text-muted-foreground px-2 py-0.5 rounded"
                          >
                            {label}
                          </span>
                        ))}
                        {issue.labels.length > 3 && (
                          <span className="text-xs text-muted-foreground">
                            +{issue.labels.length - 3} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* External link */}
                  <button
                    onClick={(e) => onExternalLink(issue.url, e)}
                    className="p-1 text-muted-foreground hover:text-primary hover:bg-card rounded transition-colors shrink-0"
                    title="Open in tracker"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </button>
                </div>
              </Command.Item>
            );
          })}
        </Command.Group>
      ))}
    </>
  );
}
