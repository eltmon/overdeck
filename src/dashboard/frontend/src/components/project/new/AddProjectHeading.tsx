import type { ReactNode } from 'react';

/** Only the dialog supplies a title id. The standalone page keeps its inline heading. */
export function AddProjectHeading({ titleId, children }: { titleId?: string; children?: ReactNode }) {
  const bar = titleId
    ? 'chrome-control -mx-6 -mt-12 mb-4 border-b border-chrome-border bg-chrome px-6 py-4 font-display'
    : '';
  return (
    <div className={`flex items-baseline justify-between gap-4 ${bar}`}>
      <h1 id={titleId} className="text-xl font-semibold text-foreground">Add a project</h1>
      {children}
    </div>
  );
}
