/**
 * PAN-6397 FR-14: the merge train as one line under Project Home's lanes.
 *
 * A branch icon, "Merge train on/off", the number of cars waiting, a
 * Details toggle that shows the project's `ProjectTrainCard` below, and the
 * project's Train switch. It renders nothing while the project has nothing
 * to merge, so an idle train takes no space; a failed board read shows one
 * "Could not load" line instead. The wrapper keeps
 * `id="merge-train"` for the Home anchor links.
 */
import { useState } from 'react';
import { GitBranch } from 'lucide-react';
import { ToggleSwitch } from '../../flywheel/primitives';
import type { BoardProject } from './boardTypes';
import { ProjectTrainCard } from './ProjectTrainCard';
import {
  LOAD_FAILED_LINE,
  MERGE_BACKEND_UNAVAILABLE,
  TRAIN_LINE_DETAILS,
  TRAIN_LINE_HIDE,
  TRAIN_LINE_OFF,
  TRAIN_LINE_ON,
  TRAIN_SWITCH_LABEL,
  TRAIN_SWITCH_TITLE_OFF,
  TRAIN_SWITCH_TITLE_ON,
  TRAIN_SWITCH_TITLE_ON_MANUAL,
  trainLineWaiting,
} from './trainCopy';
import { TRAIN_PLACE, boardHasMerging, useMergeBackendUnavailable, useMergeRuns, useMergeTrainBoard, whatToMerge, type LiveMergeRun } from './useMergeTrainBoard';
import { useProjectTrainSwitch } from './useProjectTrainSwitch';

export interface MergeTrainLineProps {
  projectKey: string;
  /** Poll while on screen. */
  active: boolean;
  onNavigateIssue?: (issueId: string) => void;
  /**
   * PAN-8285: the place of the line while the page holds its rows, with the remembered height of its first row. Null: it
   * has none, so the line waits. Undefined: nothing is held.
   */
  place?: { height?: number } | null;
}

export function MergeTrainLine({ projectKey, active, onNavigateIssue, place }: MergeTrainLineProps) {
  const { data: board, isError } = useMergeTrainBoard({ projectKey, active });
  const backendUnavailable = useMergeBackendUnavailable(active);
  const runs = useMergeRuns(active && boardHasMerging(board));
  if (place === null) return null;
  const { failed, project } = whatToMerge(board, isError, projectKey);
  const style = { minHeight: place?.height };
  // A failed read is not an idle train: say so in one line rather than hide it.
  if (failed) {
    return (
      <div id="merge-train" data-testid="merge-train-line" className="scroll-mt-4 border-b border-border">
        <div data-place={TRAIN_PLACE} style={style} className="flex min-h-[37px] items-center gap-[8px] px-[14px] py-[6px] text-[12px] text-muted-foreground">
          <GitBranch aria-hidden className="h-[13px] w-[13px] shrink-0" />
          <span data-testid="merge-train-line-error">{LOAD_FAILED_LINE}</span>
        </div>
      </div>
    );
  }
  if (!project) return place ? <div aria-hidden className="border-b border-border"><div style={style} className="min-h-[37px]" /></div> : null;
  return (
    <MergeTrainLineBody
      project={project}
      masterEnabled={board?.masterEnabled ?? true}
      runs={runs}
      backendUnavailable={backendUnavailable}
      onNavigateIssue={onNavigateIssue}
      minHeight={place?.height}
    />
  );
}

interface MergeTrainLineBodyProps {
  project: BoardProject;
  masterEnabled: boolean;
  runs: ReadonlyMap<string, LiveMergeRun>;
  backendUnavailable: boolean;
  onNavigateIssue?: (issueId: string) => void;
  minHeight?: number;
}

function MergeTrainLineBody({ project, masterEnabled, runs, backendUnavailable, onNavigateIssue, minHeight }: MergeTrainLineBodyProps) {
  const [expanded, setExpanded] = useState(false);
  const trainSwitch = useProjectTrainSwitch(project);
  const on = masterEnabled && project.enabled;
  const waiting = project.cars.length;
  return (
    <div id="merge-train" data-testid="merge-train-line" className="scroll-mt-4 border-b border-border">
      <div data-place={TRAIN_PLACE} style={{ minHeight }} className="flex min-h-[37px] items-center gap-[8px] px-[14px] py-[6px] text-[12px]">
        <GitBranch aria-hidden className="h-[13px] w-[13px] shrink-0 text-muted-foreground" />
        <span className="font-medium text-foreground">{on ? TRAIN_LINE_ON : TRAIN_LINE_OFF}</span>
        {waiting > 0 && <span className="text-muted-foreground" data-testid="merge-train-line-waiting">{trainLineWaiting(waiting)}</span>}
        <button
          type="button"
          className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          aria-expanded={expanded}
          data-testid="merge-train-line-details"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? TRAIN_LINE_HIDE : TRAIN_LINE_DETAILS}
        </button>
        <span className="ml-auto">
          <ToggleSwitch
            label={TRAIN_SWITCH_LABEL}
            checked={trainSwitch.on}
            disabled={trainSwitch.pending}
            title={trainSwitch.on ? (project.manualMerge ? TRAIN_SWITCH_TITLE_ON_MANUAL : TRAIN_SWITCH_TITLE_ON) : TRAIN_SWITCH_TITLE_OFF}
            testId={`merge-train-switch-${project.projectKey}`}
            onChange={(next) => trainSwitch.set(next)}
          />
        </span>
      </div>
      {expanded && (
        <div className="space-y-2 px-[14px] pb-[12px]">
          {backendUnavailable && (
            <p className="rounded-md border border-border bg-muted px-3 py-2 text-[11px] text-foreground" data-testid="merge-backend-unavailable">
              {MERGE_BACKEND_UNAVAILABLE}
            </p>
          )}
          <ProjectTrainCard project={project} masterEnabled={masterEnabled} runs={runs} onNavigateIssue={onNavigateIssue} hideSwitch />
        </div>
      )}
    </div>
  );
}
