import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { nameOf, type CatalogRepository } from '../../../lib/organizationCatalog';
import { ProjectStarButton } from '../../frame/ProjectStarButton';
import { RowButton } from '../../home/sheet/RowButton';

export interface RepositoryRowProps {
  repository: CatalogRepository;
  /** When GitHub gave the list: the last change is told as of then. */
  readAt: string;
  /** Left out when no star can be saved here. */
  star?: { starred: boolean; onToggle: () => void };
  /** Opens the project of this repository, when it is one here. */
  onOpen?: () => void;
  /** Opens the clone form for this repository. */
  onWorkHere: () => void;
}

/** PAN-7686: one repository of an organization that is only a name here: nothing of it is on this computer. */
export function RepositoryRow({ repository, readAt, star, onOpen, onWorkHere }: RepositoryRowProps) {
  const { nameWithOwner, description, language, isArchived, isFork, pushedAt } = repository;
  const name = nameOf(repository);
  const facts = [
    language,
    pushedAt ? `last change ${formatRelativeTime(pushedAt, new Date(readAt))}` : 'no commits yet',
    isArchived && 'archived',
    isFork && 'fork',
  ].filter(Boolean).join(', ');
  return (
    <li data-testid={`browse-repository-${name}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-3 py-2 first:border-t-0">
      {star && <ProjectStarButton name={name} starred={star.starred} onToggle={star.onToggle} testId={`browse-star-${name}`} />}
      <div className="min-w-0 flex-1 basis-[200px]">
        <span className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">{name}</span>
        <span className="block text-xs text-muted-foreground">{facts}</span>
        {description && <span title={description} className="block truncate text-xs text-muted-foreground">{description}</span>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <a
          href={`https://github.com/${nameWithOwner}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-7 items-center whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          Look on GitHub <span className="sr-only">{name}</span>
        </a>
        <RowButton onClick={onOpen ?? onWorkHere}>
          {onOpen ? 'Open' : 'Work on it here'} <span className="sr-only">{name}</span>
        </RowButton>
      </div>
    </li>
  );
}
