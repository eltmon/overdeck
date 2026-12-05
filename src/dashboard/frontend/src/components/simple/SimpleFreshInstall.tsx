/**
 * PAN-6033 (FR-10) — Simple Home before any work exists: the first-project
 * card (only when no project is registered), "Things to try" starter chips
 * that put their text in the composer (C-1), and one dashed line saying
 * where work will show up.
 */
import { MessageSquare } from 'lucide-react';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useAddProjectDialog } from '../project/new/addProjectDialogStore';
import { useHomeComposerSeed } from '../home/homeComposerSeed';
import { HomeSection } from '../home/sheet/HomeSection';
import { RowButton } from '../home/sheet/RowButton';

const S = SIMPLE_STRINGS.home;

export function SimpleFreshInstall({ showFirstProject }: { showFirstProject: boolean }) {
  return (
    <>
      {showFirstProject && (
        <section aria-labelledby="first-project-title" className="mt-10 rounded-xl border border-border bg-card px-5 py-4">
          <h2 id="first-project-title" className="text-[15px] font-semibold text-foreground">{S.firstProjectTitle}</h2>
          <p className="mt-1.5 max-w-[64ch] text-[13px] text-body-foreground">{S.firstProjectBody}</p>
          <div className="mt-3.5 flex flex-wrap gap-2">
            <RowButton variant="primary" onClick={() => useAddProjectDialog.getState().show('new')}>{S.addProject}</RowButton>
            <RowButton onClick={() => useAddProjectDialog.getState().show('clone')}>{S.cloneFromGitHub}</RowButton>
          </div>
        </section>
      )}
      <HomeSection title={S.thingsToTryTitle} bare>
        <div className="flex flex-wrap gap-2">
          {S.starters.map((text) => (
            <button
              key={text}
              type="button"
              onClick={() => useHomeComposerSeed.getState().request(text)}
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left text-[13px] text-foreground transition-colors hover:bg-accent"
            >
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              {text}
            </button>
          ))}
        </div>
        <div className="mt-7 rounded-[10px] border border-dashed border-border px-4 py-3.5 text-[12.5px] text-muted-foreground">{S.emptySheet}</div>
      </HomeSection>
    </>
  );
}
