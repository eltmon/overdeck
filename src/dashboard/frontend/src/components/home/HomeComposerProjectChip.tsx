/**
 * PAN-4280 (WI-8, D4/D4a) — the Home composer's project chip. Shows which
 * project a conversation or terminal will start in and lets the user change
 * it, including "Add a project…", which opens the Add-project dialog over Home
 * (PAN-4281; it navigated to /projects/new before the dialog existed).
 *
 * PAN-6126 (WI-3): the menu renders through the shared ProjectPickerList
 * (frame/ProjectPickerList.tsx) — the same rows, owner groups, filter and
 * status word as the project switcher, over registered projects only — then
 * "Not in a project" and "Add a project…" below a separator. The trigger
 * avoids any `pickerBtn` class: Playwright takes the first
 * `[class*="pickerBtn"]` on Home as the model picker.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Folder, FolderPlus, House } from 'lucide-react';

import { issuePrefixesOf, type RegisteredProjectLite, type ProjectData } from '../CommandDeck/projectsData';
import { useProjectPersonal } from '../../lib/projectPersonal';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useAddProjectDialog } from '../project/new/addProjectDialogStore';
import { useFloatingPickerPosition } from '../chat/useFloatingPickerPosition';
import { PROJECT_ROW_CLASS, ProjectPickerList, useDeckProjectList } from '../frame/ProjectPickerList';

const NO_PROJECT_SUB = "Good for questions that don't touch code";

export interface HomeComposerProjectChipProps {
  projects: RegisteredProjectLite[];
  value: string | undefined;
  onChange: (key: string | undefined) => void;
  disabled?: boolean;
}

/**
 * D-3: registered projects only, each merged with the deck row of the same
 * key (for its status-word features), or a fallback with no features when
 * the deck list has not loaded or has no matching row. Issue-only deck
 * groups are excluded because their key is not a registered project. Sorted
 * by display name.
 */
export function pickerProjects(registered: RegisteredProjectLite[], deck: ProjectData[]): ProjectData[] {
  const deckByKey = new Map(deck.map((project) => [project.key, project]));
  return registered
    .map((project): ProjectData => deckByKey.get(project.key) ?? {
      key: project.key,
      name: project.name ?? project.key,
      path: project.path,
      githubRepo: project.githubRepo,
      gitlabRepo: project.gitlabRepo,
      owner: project.owner,
      issuePrefixes: issuePrefixesOf(project),
      features: [],
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function projectLabel(project: RegisteredProjectLite): string {
  return project.name ?? project.key;
}

export function HomeComposerProjectChip({ projects, value, onChange, disabled }: HomeComposerProjectChipProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // The menu is portaled to <body> with fixed positioning so the Home card's
  // overflow and the app header cannot clip it; it opens up or down to fit.
  const { style: menuStyle } = useFloatingPickerPosition(open, triggerRef, menuRef, { preferredHeight: 360 });

  const deck = useDeckProjectList();
  const rows = pickerProjects(projects, deck);
  useProjectPersonal(rows.length > 0); // read before the menu opens, so its first rows are in their final order

  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('input, [role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (wrapperRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [close, open]);

  const selected = value ? projects.find((p) => p.key === value) : undefined;
  const chipLabel = selected ? `In ${projectLabel(selected)}` : SIMPLE_STRINGS.home.chipNoProject;

  const choose = (key: string | undefined) => {
    onChange(key);
    close();
  };

  return (
    <div ref={wrapperRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        className="inline-flex h-7 min-w-0 w-full max-w-full items-center @[570px]/home-composer:w-auto gap-1.5 rounded-md border border-border bg-foreground/[0.03] px-2 text-xs text-foreground hover:bg-foreground/[0.06] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50 aria-expanded:bg-foreground/[0.06]"
        data-testid="home-composer-project"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Where the work runs"
      >
        <Folder size={14} className="shrink-0" />
        <span className="min-w-0 truncate flex-1 text-left @[570px]/home-composer:flex-initial">{chipLabel}</span>
        <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="Choose a project"
          style={menuStyle}
          className="z-[9999] w-[300px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-floating"
        >
          <ProjectPickerList
            projects={rows}
            isSelected={(p) => p.key === value}
            onPick={(p) => choose(p.key)}
            rowTestId={(p) => `home-project-row-${p.key}`}
            filterTestId="home-project-filter"
            showCheck
            starRole="menuitemcheckbox"
          />
          <hr className="my-1 border-0 border-t border-border" />
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(undefined)}
            className={`${PROJECT_ROW_CLASS} text-body-foreground`}
          >
            <House size={14} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block">{SIMPLE_STRINGS.home.chipNoProject}</span>
              <span className="block text-[11px] text-muted-foreground">{NO_PROJECT_SUB}</span>
            </span>
            {!value && <Check aria-hidden size={14} className="shrink-0" />}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              useAddProjectDialog.getState().show();
            }}
            className={`${PROJECT_ROW_CLASS} text-body-foreground`}
          >
            <FolderPlus size={14} className="shrink-0" />
            {SIMPLE_STRINGS.home.chipAddProject}
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
