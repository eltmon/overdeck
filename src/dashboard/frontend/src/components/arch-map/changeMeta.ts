/** How a change's source reads in the side panel and the Unmapped list (PAN-6725). Pure. */
import type { ImpactChange } from '@overdeck/contracts'

export type ChangeGroup = 'Plan items' | 'Pull requests' | 'Workspace' | 'Commits'

/** Side panel order (FR-5). */
export const CHANGE_GROUPS: readonly ChangeGroup[] = ['Plan items', 'Pull requests', 'Workspace', 'Commits']

export function changeGroup(change: ImpactChange): ChangeGroup {
  switch (change.source.kind) {
    case 'plan-item':
      return 'Plan items'
    case 'pull-request':
      return 'Pull requests'
    case 'workspace':
      return 'Workspace'
    case 'commit':
      return 'Commits'
  }
}

/**
 * plan-item: "<issueId ?? 'plan'> · <itemTitle>"; pull-request: "<issueId> · PR #<last URL segment> · <state>";
 * workspace: "<issueId> · uncommitted" | "<issueId> · committed on the branch"; commit: "<sha first 8> · <subject>".
 */
export function changeMeta(change: ImpactChange): string {
  const source = change.source
  switch (source.kind) {
    case 'plan-item':
      return `${source.issueId ?? 'plan'} · ${source.itemTitle}`
    case 'pull-request': {
      const number = source.url.replace(/\/+$/, '').split('/').pop() ?? ''
      return `${source.issueId} · PR #${number} · ${source.state}`
    }
    case 'workspace':
      return `${source.issueId} · ${source.uncommitted ? 'uncommitted' : 'committed on the branch'}`
    case 'commit':
      return `${source.sha.slice(0, 8)} · ${source.subject}`
  }
}

/** NFR-3: lists render at most this many rows, then one "and <n> more" line. */
export const ROW_CAP = 200
