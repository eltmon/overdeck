/**
 * PAN-4280 (WI-8, D4/D4a) — the Home composer's project chip. Shows which
 * project a conversation or terminal will start in and lets the user change
 * it, including "Add a project…", which opens the Add-project dialog over Home
 * (PAN-4281; it navigated to /projects/new before the dialog existed).
 *
 * PAN-6032 (WI-6, FR-7): one copy for both modes. The menu has a search field,
 * a "Recent" group (projects with working agents first, at most eight, each
 * with "<n> active"), "Show all <n> projects", then "Not in a project" and
 * "Add a project…". The trigger avoids any `pickerBtn` class: Playwright takes
 * the first `[class*="pickerBtn"]` on Home as the model picker.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Folder, FolderPlus, House, MoreHorizontal, Search } from 'lucide-react';

import type { RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useAddProjectDialog } from '../project/new/addProjectDialogStore';
import { useFloatingPickerPosition } from '../chat/useFloatingPickerPosition';

const RECENT_LIMIT = 8;
const NO_PROJECT_SUB = "Good for questions that don't touch code";

const ROW_CLASS =
  'flex w-full cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground outline-none hover:bg-accent focus-visible:bg-accent';

export interface HomeComposerProjectChipProps {
  projects: RegisteredProject[];
  value: string | undefined;
  onChange: (key: string | undefined) => void;
  /** Working agents per project key (D-9); projects with agents sort first in Recent. */
  activeCounts?: Record<string, number>;
  disabled?: boolean;
}

function projectLabel(project: RegisteredProject): string {
  return project.name ?? project.key;
}

export function HomeComposerProjectChip({ projects, value, onChange, activeCounts = {}, disabled }: HomeComposerProjectChipProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // The menu is portaled to <body> with fixed positioning so the Home card's
  // overflow and the app header cannot clip it; it opens up or down to fit.
  const { style: menuStyle } = useFloatingPickerPosition(open, triggerRef, menuRef, { preferredHeight: 360 });

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setShowAll(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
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

  const needle = query.trim().toLowerCase();
  let rows: RegisteredProject[];
  if (needle) {
    rows = projects.filter((p) => p.key.toLowerCase().includes(needle) || (p.name ?? '').toLowerCase().includes(needle));
  } else {
    // Array.prototype.sort is stable, so ties keep the given order.
    const byActivity = [...projects].sort((a, b) => (activeCounts[b.key] ?? 0) - (activeCounts[a.key] ?? 0));
    rows = showAll ? byActivity : byActivity.slice(0, RECENT_LIMIT);
  }
  const canShowAll = !needle && !showAll && projects.length > RECENT_LIMIT;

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
        className="inline-flex h-7 min-w-0 max-w-[220px] items-center max-sm:w-full max-sm:max-w-none gap-1.5 rounded-md border border-border bg-foreground/[0.03] px-2 text-xs text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:border-ring disabled:opacity-50 aria-expanded:bg-foreground/[0.06]"
        data-testid="home-composer-project"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Where the work runs"
      >
        <Folder size={14} className="shrink-0" />
        <span className="min-w-0 truncate max-sm:flex-1 max-sm:text-left">{chipLabel}</span>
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
          <div className="mb-1 flex h-8 items-center gap-2 rounded-sm border-b border-border px-2 text-muted-foreground focus-within:outline focus-within:outline-2 focus-within:outline-ring">
            <Search size={14} className="shrink-0" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a project…"
              aria-label="Find a project"
              className="min-w-0 flex-1 border-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
            <kbd className="shrink-0 text-[11px] text-muted-foreground">{projects.length}</kbd>
          </div>
          {!needle && projects.length > 0 && (
            <div className="px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">Recent</div>
          )}
          {rows.map((project) => {
            const count = activeCounts[project.key] ?? 0;
            const isSelected = project.key === value;
            return (
              <button
                key={project.key}
                type="button"
                role="menuitem"
                onClick={() => choose(project.key)}
                className={ROW_CLASS}
              >
                <Folder size={14} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{projectLabel(project)}</span>
                {count > 0 && <span className="shrink-0 text-[11px] text-muted-foreground">{count} active</span>}
                {isSelected && <Check size={14} className="shrink-0" />}
              </button>
            );
          })}
          {canShowAll && (
            <button
              type="button"
              role="menuitem"
              onClick={() => setShowAll(true)}
              className={`${ROW_CLASS} text-muted-foreground`}
            >
              <MoreHorizontal size={14} className="shrink-0" />
              Show all {projects.length} projects
            </button>
          )}
          <hr className="my-1 border-0 border-t border-border" />
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(undefined)}
            className={ROW_CLASS}
          >
            <House size={14} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block">{SIMPLE_STRINGS.home.chipNoProject}</span>
              <span className="block text-[11px] text-muted-foreground">{NO_PROJECT_SUB}</span>
            </span>
            {!value && <Check size={14} className="shrink-0" />}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              useAddProjectDialog.getState().show();
            }}
            className={`${ROW_CLASS} text-muted-foreground`}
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
