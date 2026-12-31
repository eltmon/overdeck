import type { ComponentProps } from 'react';

import { KanbanBoard } from '../components/KanbanBoard';
import { useProjectResolver } from '../lib/selectors/projectOf';
import { selectIssues, useDashboardStore } from '../lib/store';
import { selectWorkIssues } from '../lib/work/workIssues';
import { useWorkFilters } from '../lib/work/workRoute';
import type { Issue } from '../types';

/** The Board with the groups of the store, as `WorkIssues` gives them, without the bar and the numbers above it. */
export function WorkBoard({ project = null, query = '', ...props }: Omit<ComponentProps<typeof KanbanBoard>, 'groups' | 'filters'>) {
  const issues = useDashboardStore(selectIssues) as Issue[];
  const derivedByIssueId = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const panes = useDashboardStore((state) => state.backendPanesById);
  const filters = useWorkFilters();
  const resolver = useProjectResolver();
  const { groups } = selectWorkIssues({ issues, derivedByIssueId, panes: Object.values(panes), filters, project, query, resolver });
  return <KanbanBoard groups={groups} filters={filters} project={project} query={query} {...props} />;
}
