/**
 * ConversationsFilterMenu — the Conversations list's filter button (PAN-7480
 * WI-3). It replaces three rows of switches: which sections show (PAN-5293
 * F-D13), who started the conversation (PAN-6825), and this project or all of
 * them (PAN-5343 H-D2). A dot marks a choice that is not the default, and the
 * tooltip names it.
 */

import { useRef, useState, type ReactNode } from 'react';
import { Check, ListFilter } from 'lucide-react';
import { setConversationFilters, useListOnScreen, useProjectLists } from '../../lib/leftLists';
import { countConversations } from '../CommandDeck/conversation-origin';
import { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL } from '../CommandDeck/projectsData';
import { CONVERSATION_ORIGIN_FILTERS, CONVERSATION_ORIGIN_FILTER_LABELS } from '../palette-conversation-hits';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';
import { useShownConversations } from './useListTabFacts';

/** Counts only while the menu is open. */
function EverythingLabel({ selectedProject }: { selectedProject: string }) {
  return <>Everything ({countConversations(useShownConversations(selectedProject))})</>;
}

function Choice({ testId, checked, onPick, children }: { testId: string; checked: boolean; onPick: () => void; children: ReactNode }) {
  return (
    <MenuItemButton role="menuitemradio" aria-checked={checked} data-testid={testId} onClick={onPick}>
      {children}
      {checked && <Check aria-hidden size={14} className="ml-auto" />}
    </MenuItemButton>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <p aria-hidden className="px-3 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

export function ConversationsFilterMenu({ selectedProject, onShowThisProject, onShowAllProjects }: {
  selectedProject: string;
  onShowThisProject: () => void;
  onShowAllProjects: () => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { scope, origin } = useProjectLists(selectedProject).conversations;
  const onScreen = useListOnScreen(selectedProject, 'conversations');
  if (open && !onScreen) setOpen(false);
  const allProjects = selectedProject === ALL_PROJECTS_KEY;
  const chosen = [
    scope === 'all' ? 'Everything' : null,
    origin !== 'mine' ? `Started by: ${CONVERSATION_ORIGIN_FILTER_LABELS[origin]}` : null,
  ].filter(Boolean).join(' · ');
  const name = chosen ? `Filter conversations, now ${chosen}` : 'Filter conversations';
  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="conversations-filter"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={name}
        title={name}
        onClick={() => setOpen(!open)}
        className="list-row relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground"
      >
        <ListFilter aria-hidden className="h-3.5 w-3.5" />
        {chosen && <span aria-hidden data-testid="conversations-filter-dot" className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-primary" />}
      </button>
      {open && (
        <>
          <MenuOverlay onClick={() => setOpen(false)} />
          <MenuSurface
            aria-label="Filter conversations"
            data-testid="conversations-filter-menu"
            onClose={() => setOpen(false)}
            returnFocusRef={triggerRef}
            anchorRef={triggerRef}
            anchorSide="bottom-end"
            className="fixed z-[1000] w-[210px]"
          >
            <Group label="Show">
              <Choice testId="conversation-scope-active" checked={scope === 'active'} onPick={pick(() => setConversationFilters(selectedProject, { scope: 'active' }))}>Needs you and Inbox</Choice>
              <Choice testId="conversation-scope-all" checked={scope === 'all'} onPick={pick(() => setConversationFilters(selectedProject, { scope: 'all' }))}><EverythingLabel selectedProject={selectedProject} /></Choice>
            </Group>
            <MenuSeparator />
            <Group label="Started by">
              {CONVERSATION_ORIGIN_FILTERS.map((filter) => (
                <Choice key={filter} testId={`conversation-origin-${filter}`} checked={origin === filter} onPick={pick(() => setConversationFilters(selectedProject, { origin: filter }))}>
                  {CONVERSATION_ORIGIN_FILTER_LABELS[filter]}
                </Choice>
              ))}
            </Group>
            <MenuSeparator />
            <Group label="Of">
              <Choice testId="conversation-deck-scope-project" checked={!allProjects} onPick={pick(() => { if (allProjects) onShowThisProject(); })}>This project</Choice>
              <Choice testId="conversation-deck-scope-all" checked={allProjects} onPick={pick(() => { if (!allProjects) onShowAllProjects(); })}>{ALL_PROJECTS_LABEL}</Choice>
            </Group>
          </MenuSurface>
        </>
      )}
    </>
  );
}
