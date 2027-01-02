/**
 * ListTabs — the heads of the left column's two lists (PAN-7480 FR-3, FR-4):
 * the tabs Conversations and Issues, or with both lists on screen a heading per
 * list that folds it, and the button that changes between the two. Each head
 * has the list's count and one dot: amber when a person is needed, else blue
 * when something works.
 */

import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, PanelTop, Rows2 } from 'lucide-react';
import { chooseLeftList, toggleListFolded, useLeftLists, useProjectLists, type LeftList } from '../../lib/leftLists';
import { listTabName, useConversationTabFacts, useIssueTabFacts, type ListTabFacts } from './useListTabFacts';
import styles from './leftLists.module.css';

const LISTS: readonly LeftList[] = ['conversations', 'issues'];
const LABELS: Record<LeftList, string> = { conversations: 'Conversations', issues: 'Issues' };

export const listTabId = (list: LeftList) => `left-list-tab-${list}`;
export const listPanelId = (list: LeftList) => `left-list-${list}`;

interface FactsProps { selectedProject: string | null; children: (facts: ListTabFacts) => ReactNode }
// One component per list, so a change in one list renders only its own head.
const FACTS: Record<LeftList, (props: FactsProps) => ReactNode> = {
  conversations: function ConversationFacts({ selectedProject, children }) { return children(useConversationTabFacts(selectedProject)); },
  issues: function IssueFacts({ selectedProject, children }) { return children(useIssueTabFacts(selectedProject)); },
};

function HeadContent({ list, facts }: { list: LeftList; facts: ListTabFacts }) {
  const dot = facts.needsYou > 0 ? 'bg-state-needs-you' : facts.working > 0 ? 'bg-activity' : null;
  return (
    <>
      <span className="truncate">{LABELS[list]}</span>{' '}
      {facts.count !== null && <span data-testid={`left-list-count-${list}`} className={styles.count}>{facts.count}</span>}
      {dot && <span data-testid={`left-list-dot-${list}`} className={`h-[7px] w-[7px] shrink-0 rounded-full ${dot}`} />}
    </>
  );
}

export function ListTabs({ selectedProject }: { selectedProject: string | null }) {
  const both = useLeftLists((state) => state.layout === 'both');
  const { tab: chosen } = useProjectLists(selectedProject);
  const tabsRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent) => {
    const at = LISTS.indexOf(chosen);
    const next = { ArrowLeft: LISTS[(at + 1) % 2], ArrowRight: LISTS[(at + 1) % 2], Home: LISTS[0], End: LISTS[1] }[event.key];
    if (!next) return;
    event.preventDefault();
    chooseLeftList(selectedProject, next);
    tabsRef.current?.querySelector<HTMLElement>(`#${listTabId(next)}`)?.focus();
  };

  return (
    <>
      {!both && (
        <div className={styles.bar}>
          <div ref={tabsRef} role="tablist" aria-label="Lists" className="flex min-w-0 items-stretch" onKeyDown={onKeyDown}>
            {LISTS.map((list) => {
              const Facts = FACTS[list];
              return (
                <Facts key={list} selectedProject={selectedProject}>
                  {(facts) => (
                    <button
                      type="button"
                      role="tab"
                      id={listTabId(list)}
                      data-testid={listTabId(list)}
                      aria-selected={chosen === list}
                      aria-controls={listPanelId(list)}
                      aria-label={listTabName(list, facts)}
                      tabIndex={chosen === list ? 0 : -1}
                      onClick={() => chooseLeftList(selectedProject, list)}
                      className={styles.tab}
                    >
                      <HeadContent list={list} facts={facts} />
                    </button>
                  )}
                </Facts>
              );
            })}
          </div>
        </div>
      )}
      {/* One element in both layouts, so a press keeps the focus. */}
      <button
        type="button"
        data-testid="left-lists-both"
        aria-pressed={both}
        aria-label={both ? 'Back to tabs' : 'Show both lists'}
        title={both ? 'Back to tabs' : 'Show both lists'}
        onClick={() => useLeftLists.setState({ layout: both ? 'tabs' : 'both' })}
        className={`list-row ${styles.both}`}
      >
        {both ? <PanelTop aria-hidden className="h-4 w-4" /> : <Rows2 aria-hidden className="h-4 w-4" />}
      </button>
    </>
  );
}

/** The heading of one list while both are on screen. */
export function ListHeading({ list, selectedProject }: { list: LeftList; selectedProject: string | null }) {
  const folded = useLeftLists((state) => state.folded[list]);
  const Facts = FACTS[list];
  return (
    <Facts selectedProject={selectedProject}>
      {(facts) => (
        <button
          type="button"
          data-testid={`left-list-heading-${list}`}
          aria-expanded={!folded}
          aria-controls={listPanelId(list)}
          aria-label={listTabName(list, facts)}
          onClick={() => toggleListFolded(list)}
          className={`list-row ${styles.heading}`}
        >
          <ChevronDown aria-hidden className={`h-3.5 w-3.5 shrink-0 text-muted-foreground ${folded ? '-rotate-90' : ''}`} />
          <HeadContent list={list} facts={facts} />
        </button>
      )}
    </Facts>
  );
}
