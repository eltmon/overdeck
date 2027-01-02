/**
 * A button that chooses a project (PAN-7687, PAN-8034): it opens the shared ProjectPickerList, with
 * its search, stars and owner groups. Home and the Order books page offer All projects above the
 * projects; the form for a new book does not, because a book belongs to one project.
 */
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronsUpDown } from 'lucide-react';

import { useProjectPersonal } from '../../lib/projectPersonal';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL } from '../CommandDeck/projectsData';
import { ProjectMark } from './ProjectMark';
import { PROJECT_ROW_CLASS, ProjectPickerList, useDeckProjectList } from './ProjectPickerList';
import { pickerProjects } from '../home/HomeComposerProjectChip';
import { MenuOverlay, MenuSeparator, PopoverSurface } from '../shared/ContextMenu';

interface ProjectChoiceButtonProps {
  /** A registration key, `ALL_PROJECTS_KEY`, or null while nothing is chosen. */
  value: string | null;
  onChange: (key: string) => void;
  /** Offers All projects as the first choice. */
  allowAll?: boolean;
  /** What the button chooses; its accessible name is this and the shown choice. */
  label: string;
  /** The button's text while nothing is chosen. */
  placeholder: string;
  className?: string;
}

export function ProjectChoiceButton({ value, onChange, allowAll = false, label, placeholder, className = '' }: ProjectChoiceButtonProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const registered = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const projects = pickerProjects(registered.data ?? [], useDeckProjectList());
  useProjectPersonal(projects.length > 0); // read before the menu opens, so its first rows are in their final order

  const isAll = value === ALL_PROJECTS_KEY;
  const text = isAll ? ALL_PROJECTS_LABEL : value === null ? placeholder : projects.find((project) => project.key === value)?.name ?? value;
  const close = () => setOpen(false);
  const pick = (key: string) => {
    close();
    onChange(key);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${label}: ${text}`}
        title={text}
        onClick={() => setOpen((shown) => !shown)}
        className={`flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-left text-[12px] text-foreground hover:bg-accent ${className}`}
      >
        <span className="min-w-0 flex-1 truncate">{text}</span>
        <ChevronsUpDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>
      {open && createPortal(
        <>
          <MenuOverlay onClick={close} />
          <PopoverSurface
            aria-label="Choose a project"
            onClose={close}
            returnFocusRef={triggerRef}
            anchorRef={triggerRef}
            anchorSide="bottom-start"
            className="fixed z-[1000] max-h-[70vh] w-[460px] max-w-[calc(100vw-16px)] overflow-y-auto"
          >
            <ProjectPickerList
              projects={projects}
              isSelected={(project) => project.key === value}
              onPick={(project) => pick(project.key)}
              rowTestId={(project) => `project-choice-${project.key}`}
              filterTestId="project-choice-filter"
              rowTitle={(project) => project.name}
              header={(
                <>
                  {allowAll && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => pick(ALL_PROJECTS_KEY)}
                        aria-current={isAll ? 'true' : undefined}
                        className={`${PROJECT_ROW_CLASS} ${isAll ? 'text-foreground' : 'text-body-foreground'}`}
                      >
                        <ProjectMark size="sm" name={ALL_PROJECTS_LABEL} muted glyph="✱" />
                        <span className="truncate">{ALL_PROJECTS_LABEL}</span>
                      </button>
                      <MenuSeparator />
                    </>
                  )}
                  {projects.length === 0 && (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">
                      {registered.isSuccess ? 'No projects' : registered.isError ? 'Projects could not be loaded.' : 'Loading projects…'}
                    </p>
                  )}
                </>
              )}
            />
          </PopoverSurface>
        </>,
        document.body,
      )}
    </>
  );
}
