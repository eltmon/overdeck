/**
 * ProjectSwitcher — the left column's project picker (PAN-5293 F-D7, F-D8).
 * Replaces the Sidebar's Projects tree.
 *
 * The button shows the selected project's mark (two-letter initials) and name;
 * its tooltip holds the path, or the counts of All projects (PAN-7480). Its menu
 * renders every registered project through the shared
 * ProjectPickerList (PAN-6126 WI-2): Starred, Used lately and the owner groups
 * (PAN-7679), each row with its machine count, its status word and what changed there since the
 * person looked (PAN-7685), then No project, projects on
 * other machines, Add a project, Manage projects (PAN-7684), Browse an organization (PAN-7686), New workspace and,
 * for a selected project, its
 * CI, deploy and identity, Review branches, which opens the branch review page
 * in a new window (PAN-6703), Rename (edited in place of the name) and Copy
 * project name. PAN-5343 H-D2: the first menu item selects the All projects
 * deck. A filter input appears when there are more than 8 projects.
 */

import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Building2, ChevronsUpDown, Copy, FolderPlus, GitCompare, ListChecks, Pencil, Plus } from 'lucide-react';
import { branchReviewPath } from '@overdeck/contracts';
import { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL, NO_PROJECT_KEY, NO_PROJECT_LABEL } from '../CommandDeck/projectsData';
import type { Conversation } from '../CommandDeck/ConversationList';
import { navigateToProjects } from '../../lib/navigateToProjects';
import { fetchConversations } from '../../lib/conversationListFetch';
import { openOrganizationPage } from '../../lib/organizationCatalog';
import { useProjectPersonal } from '../../lib/projectPersonal';
import { MenuOverlay, MenuSeparator, PopoverSurface } from '../shared/ContextMenu';
import { OtherMachineProjects } from '../sidebar/OtherMachineProjects';
import { Tooltip } from '../shared/Tooltip';
import { BesideMenu } from './BesideMenu';
import { ProjectFactsLine } from './ProjectFactsLine';
import { ProjectMark } from './ProjectMark';
import { ProjectPickerList, useDeckProjectList, useEmptyProjectListWords } from './ProjectPickerList';
import { ProjectRename } from './ProjectRename';
import { useMenuHint } from './useMenuHint';

export { projectInitials } from './ProjectMark';

export interface ProjectSwitcherProps {
  selectedProject: string | null;
  onSelectProject: (name: string) => void;
  onNewProject: () => void;
  onNewWorkspace: (projectKey?: string) => void;
  /** The narrow menu shows only the mark, while the lists are folded away. */
  collapsed: boolean;
}

const ACTION_CLASS = 'list-row flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium text-body-foreground';

/** A path with the home directory (/home/<user>, /Users/<user>) shortened to ~. */
export function tildeHomePath(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
}

/** PAN-5343 H-D2: the All projects subtitle, "<N> projects · <M> active". */
export function allProjectsSubtitle(projectCount: number, activeCount: number): string {
  return `${projectCount} ${projectCount === 1 ? 'project' : 'projects'} · ${activeCount} active`;
}

/** Conversations with a live session, read from the shared ['conversations'] cache (no polling of its own). */
function useActiveConversationCount(): number {
  const { data } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, staleTime: Infinity });
  return useMemo(() => (data ?? []).filter((c: Conversation) => c.sessionAlive === true).length, [data]);
}

export function ProjectSwitcher({ selectedProject, onSelectProject, onNewProject, onNewWorkspace, collapsed }: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false);
  const tip = useMenuHint(open);
  const [renaming, setRenaming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const projects = useDeckProjectList();
  useProjectPersonal(projects.length > 0); // read before the menu opens, so its first rows are in their final order

  const activeCount = useActiveConversationCount();
  const emptyWords = useEmptyProjectListWords();
  // Without the list the number of projects is not known, only the active conversations.
  const allSubtitle = projects.length === 0 && emptyWords !== 'No projects' ? `${activeCount} active` : allProjectsSubtitle(projects.length, activeCount);

  const isNoProject = selectedProject === NO_PROJECT_KEY;
  const isAllProjects = selectedProject === ALL_PROJECTS_KEY;
  const selected = selectedProject && !isNoProject && !isAllProjects ? projects.find((p) => p.name === selectedProject) : undefined;
  const label = isNoProject ? NO_PROJECT_LABEL : isAllProjects ? ALL_PROJECTS_LABEL : selected?.name ?? selectedProject ?? 'Choose a project';

  const close = () => setOpen(false);
  const pick = (name: string) => {
    onSelectProject(name);
    close();
  };

  const mark = selected
    ? <ProjectMark name={selected.name} projectKey={selected.key} />
    : <ProjectMark name={label} muted glyph={isAllProjects ? '✱' : undefined} />;
  const details = selected ? tildeHomePath(selected.path) : isAllProjects ? allSubtitle : null;

  const renameField = renaming && selected && (
    <ProjectRename projectKey={selected.key} name={selected.name} onClose={() => setRenaming(false)} onRenamed={onSelectProject} />
  );
  if (renameField && !collapsed) {
    return (
      <div className="flex min-w-0 flex-1 items-start gap-2 px-1 py-1">
        {mark}
        {renameField}
      </div>
    );
  }

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      data-testid="project-switcher"
      aria-haspopup="dialog"
      aria-expanded={open}
      title={collapsed ? undefined : details ? `${label} · ${details}` : label}
      onClick={() => (open ? close() : setOpen(true))}
      onBlur={tip.onBlur}
      className={`list-row flex min-w-0 flex-1 items-center gap-2 rounded-md text-left ${collapsed ? 'h-9 justify-center' : 'px-1 py-1'}`}
    >
      {mark}
      {collapsed && <span className="sr-only">{label}</span>}
      {!collapsed && (
        <>
          <span data-testid="project-switcher-name" className="min-w-0 truncate font-display text-sm text-foreground [font-weight:var(--thread-strong-weight,500)]">{label}</span>
          <ChevronsUpDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </>
      )}
    </button>
  );

  return (
    <div className="flex min-w-0 flex-1">
      {collapsed
        ? <Tooltip side="right" content={details ? `${label} · ${details}` : label} open={tip.open} onOpenChange={tip.onOpenChange}>{trigger}</Tooltip>
        : trigger}
      {renameField && (
        // The mark alone has no room for a name (PAN-7480).
        <BesideMenu anchorRef={triggerRef} data-testid="project-rename-card">
          <div className="flex w-64 rounded-md border border-border bg-popover p-2 shadow-overlay">{renameField}</div>
        </BesideMenu>
      )}
      {open && createPortal(
        <>
          <MenuOverlay onClick={close} />
          <PopoverSurface
            aria-label="Switch project"
            data-testid="project-switcher-menu"
            onClose={close}
            returnFocusRef={triggerRef}
            anchorRef={triggerRef}
            anchorSide={collapsed ? 'right' : 'bottom-start'}
            className="fixed z-[1000] w-[460px] max-w-[calc(100vw-16px)] max-h-[70vh] overflow-y-auto"
          >
            <ProjectPickerList
              projects={projects}
              isSelected={(p) => p.name === selectedProject}
              onPick={(p) => pick(p.name)}
              rowTestId={(p) => `project-switcher-row-${p.name}`}
              filterTestId="project-switcher-filter"
              showNews
              rowTitle={(p) => tildeHomePath(p.path)}
              header={(
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => pick(ALL_PROJECTS_KEY)}
                    data-testid="project-switcher-row-all-projects"
                    aria-current={isAllProjects ? 'true' : undefined}
                    className={`list-row flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium ${isAllProjects ? 'text-foreground' : 'text-body-foreground'}`}
                  >
                    <ProjectMark size="sm" name={ALL_PROJECTS_LABEL} muted glyph="✱" />
                    <span className="truncate">{ALL_PROJECTS_LABEL}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{allSubtitle}</span>
                  </button>
                  <MenuSeparator />
                  {projects.length === 0 && (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">{emptyWords}</p>
                  )}
                </>
              )}
            />
            <MenuSeparator />
            <button
              type="button"
              role="menuitem"
              onClick={() => pick(NO_PROJECT_KEY)}
              data-testid="project-switcher-row-no-project"
              aria-current={isNoProject ? 'true' : undefined}
              className="list-row flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium italic text-body-foreground"
            >
              <ProjectMark size="sm" name={NO_PROJECT_LABEL} muted />
              {NO_PROJECT_LABEL}
            </button>
            <OtherMachineProjects />
            <MenuSeparator />
            <button
              type="button"
              role="menuitem"
              onClick={() => { close(); onNewProject(); }}
              data-testid="project-switcher-add-project"
              className={ACTION_CLASS}
            >
              <Plus aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              Add a project
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => { close(); navigateToProjects(); }}
              data-testid="project-switcher-manage-projects"
              className={ACTION_CLASS}
            >
              <ListChecks aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              Manage projects
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => { close(); openOrganizationPage(); }}
              data-testid="project-switcher-browse-organization"
              className={ACTION_CLASS}
            >
              <Building2 aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              Browse an organization
            </button>
            {selected && (
              <>
                <MenuSeparator />
                <p className="truncate px-2 pt-1 text-[11px] font-medium text-muted-foreground">{selected.name}</p>
                <ProjectFactsLine projectKey={selected.key} className="px-2 pb-1" />
              </>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => { close(); onNewWorkspace(selected?.key); }}
              data-testid="project-switcher-new-workspace"
              className={ACTION_CLASS}
            >
              <FolderPlus aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
              {selected ? `New workspace in ${selected.name}…` : 'New workspace…'}
            </button>
            {selected && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close();
                    window.open(branchReviewPath({ project: selected.key }), '_blank', 'width=1200,height=850');
                  }}
                  data-testid="project-switcher-review-branches"
                  className={ACTION_CLASS}
                >
                  <GitCompare aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                  {`Review branches in ${selected.name}…`}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { close(); setRenaming(true); }}
                  data-testid="project-switcher-rename"
                  className={ACTION_CLASS}
                >
                  <Pencil aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                  Rename project
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close();
                    navigator.clipboard?.writeText(selected.name).catch(() => { /* not allowed */ });
                  }}
                  data-testid="project-switcher-copy-name"
                  className={ACTION_CLASS}
                >
                  <Copy aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                  Copy project name
                </button>
              </>
            )}
          </PopoverSurface>
        </>,
        document.body,
      )}
    </div>
  );
}
