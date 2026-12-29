import { Command } from 'cmdk';
import { ExternalLink, Circle } from 'lucide-react';
import { SearchResult } from '../../hooks/useSearch';
import { STATUS_LABELS } from '../../types';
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

const STATUS_COLORS: Record<string, string> = {
  // v1.2 signal law: queued = neutral, machine working = blue,
  // In Review = amber human gate, done = emerald outcome.
  backlog: 'bg-card text-card-foreground',
  todo: 'bg-muted text-muted-foreground',
  in_progress: 'bg-info text-primary-foreground',
  in_review: 'bg-warning text-warning-foreground',
  done: 'bg-success text-success-foreground',
  canceled: 'bg-muted-foreground text-primary-foreground',
};

export function SearchResults({ groupedResults, onSelect, onExternalLink }: SearchResultsProps) {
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
            const canonicalStatus = STATUS_LABELS[issue.status] || 'backlog';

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
                        <span className="text-muted-foreground">{issue.identifier}</span>
                      </span>

                      {/* Status badge */}
                      <span
                        className={`px-2 py-0.5 rounded text-xs ${
                          STATUS_COLORS[canonicalStatus] || 'bg-card text-card-foreground'
                        }`}
                      >
                        {issue.status}
                      </span>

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
                    <p className="text-sm text-foreground mt-1 line-clamp-2">{issue.title}</p>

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
