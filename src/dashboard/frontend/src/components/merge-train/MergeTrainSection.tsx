import { navigateToIssue } from '../AgentPillPopoverRow';
import { MergeTrain } from './train/MergeTrain';
import { useMergeTrainConfig, useMergeTrainConfigMutation } from './config';

/**
 * PAN-1696 fe-awaiting-merge: the merge train hosted on the merge gate.
 *
 * The merge train assembles the features that already passed review and tests
 * into one batch per project, so an operator can test that exact tree once and
 * merge it in a single click instead of merging features one at a time. It runs
 * per project — this section is the multi-project home for it.
 *
 * The toggle here is the GLOBAL default. `merge_train_enabled` is the payload
 * key on /api/merge-train/config; the server writes merge_train.enabled.
 * A project can override the global default in its cockpit settings.
 *
 * PAN-8036: in Work the page has the project and the search. The project
 * narrows the train. The search does not, because a hidden member of a batch
 * would still merge, and a line says so.
 */
export interface MergeTrainSectionProps {
  onOpenProject?: (deckKey: string) => void;
  /** The project of the page, null for all. Omitted: the train has its own chips. */
  project?: string | null;
  query?: string;
}

export function MergeTrainSection({ onOpenProject, project, query = '' }: MergeTrainSectionProps) {
  const { data: config } = useMergeTrainConfig();
  const configMutation = useMergeTrainConfigMutation();
  const enabled = config?.merge_train_enabled ?? false;

  return (
    <section className="mb-8" data-testid="awaiting-merge-merge-train">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-semibold text-foreground">Merge train</h2>
        <p className="text-xs text-muted-foreground">
          Assembles and batch-tests ready features per project, so you test one tree and merge it once.
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Merge train"
          disabled={configMutation.isPending}
          title="On: ready features are assembled into a per-project test batch you can open, test, and merge in one click. Off: features stay in the list below and merge one at a time. Individual projects can override this default in their cockpit settings."
          onClick={() => configMutation.mutate({ merge_train_enabled: !enabled })}
          className="ml-auto flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground disabled:opacity-50"
        >
          <span
            className={`relative h-4 w-7 rounded-full border transition-colors ${
              enabled ? 'border-primary/60 bg-primary/25' : 'border-border bg-muted'
            }`}
          >
            <span
              className={`absolute top-0.5 h-2.5 w-2.5 rounded-full transition-all ${
                enabled ? 'left-[15px] bg-primary' : 'left-0.5 bg-muted-foreground'
              }`}
            />
          </span>
          {enabled ? 'On' : 'Off'}
        </button>
      </div>
      {configMutation.isError ? (
        <p role="alert" className="mb-2 text-xs text-destructive">
          The merge train was not changed: {configMutation.error instanceof TypeError ? 'Overdeck did not answer.' : configMutation.error.message}
        </p>
      ) : null}
      {query.trim() ? <p className="mb-2 text-xs text-muted-foreground">The search does not narrow the merge train.</p> : null}
      <MergeTrain placement="all-projects" projectFilter={project} active onNavigateIssue={navigateToIssue} onOpenProject={onOpenProject} />
    </section>
  );
}

