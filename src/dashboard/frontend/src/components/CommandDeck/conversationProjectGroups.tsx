/**
 * conversationProjectGroups — the All projects list's per-project groups
 * (PAN-5343 H-D3).
 *
 * In the All projects deck the Inbox rows render under one header per
 * project: the project mark, its name and, right-aligned, "N working" or
 * "idle". Groups sort by name, case-insensitive; conversations under no
 * registered project come last under "No project". A row groups under its
 * own project: the list cuts tree links across projects (PAN-6990), so a
 * cross-project successor lists in its own group. The No project header
 * shows a visible dashed outline mark, not a grey-on-grey one. The headers
 * do not collapse. A real project's header opens that project's deck when
 * the list is given `onOpenProject` (PAN-5883); "No project" has no page and
 * stays inert.
 */
import { ProjectMark } from '../frame/ProjectMark';
import { isRealProjectKey, NO_PROJECT_KEY, type ConversationProjectRef } from './projectsData';
import styles from './styles/command-deck.module.css';

export type { ConversationProjectRef } from './projectsData';

export interface ProjectGroup<N> {
  key: string;
  label: string;
  nodes: N[];
  /** Root conversations in the group with an agent at work. */
  working: number;
}

/** Group top-level nodes by their root conversation's project, in H-D3 order. */
export function groupNodesByProject<N extends { conv: C }, C extends { isWorking?: boolean }>(
  nodes: readonly N[],
  groupOf: (conv: C) => ConversationProjectRef,
): ProjectGroup<N>[] {
  const byKey = new Map<string, ProjectGroup<N>>();
  for (const node of nodes) {
    const { key, label } = groupOf(node.conv);
    let group = byKey.get(key);
    if (!group) {
      group = { key, label, nodes: [], working: 0 };
      byKey.set(key, group);
    }
    group.nodes.push(node);
    if (node.conv.isWorking === true) group.working += 1;
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.key === NO_PROJECT_KEY) return b.key === NO_PROJECT_KEY ? 0 : 1;
    if (b.key === NO_PROJECT_KEY) return -1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
}

/**
 * One project's header in the grouped Inbox. Not collapsible. PAN-5883: with
 * `onOpenProject`, a real project's mark and name are a button that opens the
 * project (called with the registry key); "No project" stays inert.
 */
export function ProjectGroupHeader({ projectKey, label, working, onOpenProject }: {
  projectKey: string;
  label: string;
  working: number;
  onOpenProject?: (projectKey: string) => void;
}) {
  const mark = <ProjectMark size="sm" name={label} projectKey={projectKey} noProject={projectKey === NO_PROJECT_KEY} />;
  const name = <span className="min-w-0 flex-1 truncate">{label}</span>;
  return (
    <div
      className={`${styles.convSectionHeader} ${styles.convProjectGroupHeader}`}
      role="treeitem"
      aria-level={1}
      aria-selected={false}
      data-section="inbox"
      data-project-group={projectKey}
      data-testid={`conversation-project-group-${projectKey}`}
    >
      {onOpenProject && isRealProjectKey(projectKey) ? (
        <button
          type="button"
          className={`${styles.convProjectGroupOpen} list-row`}
          data-testid={`conversation-project-group-open-${projectKey}`}
          data-group-label=""
          onClick={() => onOpenProject(projectKey)}
        >
          {mark}
          <span className="sr-only">{'Open '}</span>
          {name}
          <span className="sr-only">{' project'}</span>
        </button>
      ) : (
        <span className={styles.convProjectGroupInert} data-group-label="">
          {mark}
          {name}
        </span>
      )}
      <span className={styles.convSectionCount}>{working > 0 ? `${working} working` : 'idle'}</span>
    </div>
  );
}
