import type { SyntheticEvent } from 'react';
import { deriveProjectCi, type ProjectCiState } from '@overdeck/contracts';
import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { projectCiTitle } from '../../lib/projectCiTitle';
import { selectProjectCi, useDashboardStore } from '../../lib/store';
import styles from './styles/command-deck.module.css';

const STATE_COLOR: Record<ProjectCiState, string> = {
  queued: 'var(--muted-foreground)',
  in_progress: 'var(--info-foreground)',
  success: 'var(--muted-foreground)',
  failure: 'var(--destructive-foreground)',
};

/** A state from before a restart has no signal colour until GitHub confirmed it. A failing one says how old it is (PAN-7623). */
export function ProjectCiChip({ projectKey }: { projectKey: string }) {
  const record = useDashboardStore(selectProjectCi(projectKey));
  const now = useNow();
  if (!record || Object.keys(record.suites).length === 0) return null;

  const { state, completed, total, href } = deriveProjectCi(record);
  const age = record.lastKnown && state === 'failure' ? ` ${formatRelativeTime(record.updatedAt, now)}` : '';
  const label = state === 'success' ? 'CI' : state === 'failure' ? `CI ✗${age}` : `CI ${completed}/${total}`;
  const open = (event: SyntheticEvent) => {
    event.stopPropagation();
    window.open(href, '_blank', 'noopener,noreferrer');
  };

  return (
    <span
      role="link"
      tabIndex={0}
      data-testid="project-ci-chip"
      data-ci-state={state}
      className={styles.projectCiChip}
      style={{ color: record.lastKnown ? 'var(--muted-foreground)' : STATE_COLOR[state] }}
      title={projectCiTitle(record, { state, completed, total })}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') open(event);
      }}
    >
      {label}
    </span>
  );
}
