/**
 * PAN-6034 (WI-17, FR-8): the header and footer of Home's `$` and `/` menus.
 * The header names the scope the list follows (the project chip, or the
 * skills turned on everywhere) and ends with the skill count, "<shown> of
 * <total>" while a filter is typed. The footer lists the menu keys, or asks
 * for a project when none is chosen, and links to the skill settings.
 */
import type { ReactNode } from 'react';
import type { ComposerMenuChromeInput } from '../chat/ComposerPromptEditor';

function headerTitle(char: '/' | '$', project: string | undefined): ReactNode {
  if (char === '/') {
    return project ? <>Commands and skills in <b className="font-medium text-foreground">{project}</b></> : 'Commands and skills';
  }
  return project
    ? <>Skills in <b className="font-medium text-foreground">{project}</b></>
    : <>Skills turned on <b className="font-medium text-foreground">everywhere</b></>;
}

/** The menuChrome callback for Home's editor; `project` is the project chip's label. */
export function homeSkillMenuChrome(project: string | undefined) {
  return ({ char, filter, skillRowsShown, skillTotal }: ComposerMenuChromeInput): { header: ReactNode; footer: ReactNode } => ({
    header: (
      <div className="flex items-baseline gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground" data-testid="home-skill-menu-header">
        <span className="min-w-0 truncate">{headerTitle(char, project)}</span>
        <span className="ml-auto shrink-0">{filter ? `${skillRowsShown} of ${skillTotal}` : skillTotal}</span>
      </div>
    ),
    footer: (
      <div className="flex items-baseline gap-2 border-t border-border px-3 py-1.5 text-xs text-muted-foreground" data-testid="home-skill-menu-footer">
        <span className="min-w-0">
          {project ? '↑↓ move · ↵ insert · Esc close' : 'Pick a project to add its project skills.'}
        </span>
        <a href="/skills" className="ml-auto shrink-0 text-primary hover:underline">Skill settings</a>
      </div>
    ),
  });
}
