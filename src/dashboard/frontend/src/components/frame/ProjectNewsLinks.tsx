import { Fragment } from 'react';

import type { NewsPart } from '../../lib/projectNews';
import { cn } from '../../lib/utils';
import { NewsPartView } from '../Stage/HomePane/ProjectNewsLine';

/**
 * PAN-7685: what changed in one project, for a list: one line that is cut off at its end, with a link for each part that
 * leads somewhere. Renders nothing without parts. A sibling of the row's or tile's button, never inside it.
 */
export function ProjectNewsLinks({ parts, className }: { parts: readonly NewsPart[]; className?: string }) {
  if (parts.length === 0) return null;
  return (
    <p data-testid="project-news-links" className={cn('truncate text-[11px] text-muted-foreground', className)}>
      {parts.map((part, index) => (
        <Fragment key={part.text}>
          {index > 0 && ' · '}
          <NewsPartView part={part} />
        </Fragment>
      ))}
    </p>
  );
}
