/**
 * PAN-8025: the question how to plan. Three choices start the planner; everything else about it stands under
 * "More options". An issue that is in planning already gets the same choices and can leave planning.
 */
import { useState } from 'react';
import { Terminal, X } from 'lucide-react';
import { DEFAULT_EFFORT, type EffortLevel } from '@overdeck/contracts';
import type { StartRequest } from '../lib/issueStart';
import { PlanEffortPicker } from './PlanEffortPicker';
import { PlanOptionCheckbox } from './PlanOptionCheckbox';
import { canUsePickerHarness, ModelHarnessPicker, type Harness } from './shared/ModelPicker';
import form from './shared/ModalForm.module.css';
import type { PlanningModels } from './usePlanningModels';

export type PlanRequest = Extract<StartRequest, { step: 'plan' }>;
type WorkspaceLocation = 'local' | 'remote';

const DOCKER_KEY = 'overdeck.planning.startDocker';
const LOCATION_KEY = 'overdeck.planning.workspaceLocation';
const CHOICE_CLASS = 'w-full rounded-lg px-4 py-3 text-left text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring';
const QUIET_CHOICE_CLASS = `${CHOICE_CLASS} border border-border bg-popover text-foreground hover:bg-accent`;

const LOCATIONS: ReadonlyArray<[WorkspaceLocation, string]> = [['local', 'Local'], ['remote', 'Remote (Fly.io)']];

export function PlanStartScreen({ issueId, inPlanning, models, aborting, onAbort, onChoose }: {
  issueId: string;
  /** The issue is in planning, and no planner runs. */
  inPlanning: boolean;
  models: PlanningModels;
  aborting: boolean;
  onAbort: () => void;
  /** `stay`: the window shows the planner instead of closing. */
  onChoose: (request: PlanRequest, stay: boolean) => void;
}) {
  // Planning agents do not need Docker, so it is off until somebody switches it on.
  const [startDocker, setStartDocker] = useState(() => localStorage.getItem(DOCKER_KEY) === 'true');
  const [workspaceLocation, setWorkspaceLocation] = useState<WorkspaceLocation>(() => (localStorage.getItem(LOCATION_KEY) === 'remote' ? 'remote' : 'local'));
  const [shadowMode, setShadowMode] = useState(false);
  const [modelOverride, setModelOverride] = useState(''); // '' = use settings default
  // The picked model row, or null before a pick; its harness (if any) is sent with it (PAN-7431).
  const [pickedRow, setPickedRow] = useState<{ harness?: Harness } | null>(null);
  const [effort, setEffort] = useState<EffortLevel>(DEFAULT_EFFORT);
  const [watchAuto, setWatchAuto] = useState(false);
  const [workAfterInterview, setWorkAfterInterview] = useState(false);

  const { defaultModel, groups, policy, roleHarness } = models;
  const harness = pickedRow ? pickedRow.harness : roleHarness;
  const effectiveModel = modelOverride || defaultModel || '';
  const harnessDecision = harness ? canUsePickerHarness(harness, effectiveModel, policy) : { allowed: true };

  const choose = (auto: boolean, autoStart: boolean) => onChoose({
    step: 'plan',
    auto,
    autoStart,
    options: { startDocker, workspaceLocation, shadowMode, model: modelOverride || undefined, harness, effort },
  }, !auto || watchAuto);

  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto p-8 pt-6">
      <div className="mb-5 flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border badge-border-signal-review badge-bg-signal-review">
        <Terminal className="h-7 w-7 text-signal-review" />
      </div>
      <h3 className="mb-2 text-center text-xl font-semibold text-foreground">
        {inPlanning ? `Go on with the planning of ${issueId}?` : `How do you want to plan ${issueId}?`}
      </h3>
      <p className="mb-6 max-w-md text-center text-sm text-muted-foreground">
        {inPlanning
          ? 'This issue is in planning, and no agent plans it right now. Start a planner again, or abort and return the issue to Todo.'
          : 'An agent reads the issue and the code, and writes the plan that the work follows.'}
      </p>

      <div className="mb-5 flex w-full max-w-md flex-col gap-2">
        <button type="button" onClick={() => choose(true, true)} className={`${form.primaryFill} ${CHOICE_CLASS}`}>
          Plan it, then build it by itself
        </button>
        <button type="button" onClick={() => choose(true, false)} className={QUIET_CHOICE_CLASS}>
          Plan it only. I look at the plan first
        </button>
        <button type="button" onClick={() => choose(false, workAfterInterview)} className={QUIET_CHOICE_CLASS}>
          Plan it with me. It will ask me questions
        </button>
        {inPlanning && (
          <button
            type="button"
            onClick={onAbort}
            disabled={aborting}
            className="mt-2 flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium badge-bg-warning text-state-needs-you transition-colors hover:bg-warning/20 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
            {aborting ? 'Aborting...' : 'Abort Planning'}
          </button>
        )}
      </div>

      <details className="w-full max-w-md">
        <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">More options</summary>
        <div className="mt-4 space-y-4">
          <PlanOptionCheckbox
            checked={watchAuto}
            onChange={setWatchAuto}
            label="Stay and watch while it plans by itself"
            hint="(this window stays open)"
          />
          <PlanOptionCheckbox
            checked={workAfterInterview}
            onChange={setWorkAfterInterview}
            label="After planning with me, start work by itself"
            hint="(an agent begins when the plan is ready)"
          />
          <PlanOptionCheckbox
            checked={shadowMode}
            onChange={setShadowMode}
            accent="primary"
            label="Shadow Engineering"
            hint="(AI observes your workflow, doesn't modify code)"
          />
          <PlanOptionCheckbox
            checked={startDocker}
            onChange={(next) => {
              setStartDocker(next);
              localStorage.setItem(DOCKER_KEY, String(next));
            }}
            label="Start Docker containers"
            hint="(dev environment ready for testing)"
          />

          <fieldset>
            <legend className="mb-2 text-sm font-medium text-foreground">Workspace Location</legend>
            <div className="flex gap-4">
              {LOCATIONS.map(([value, label]) => (
                <label key={value} className="flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name="workspaceLocation"
                    value={value}
                    checked={workspaceLocation === value}
                    onChange={() => {
                      setWorkspaceLocation(value);
                      localStorage.setItem(LOCATION_KEY, value);
                    }}
                    className="h-4 w-4 border-border bg-popover text-signal-review focus:ring-signal-review focus:ring-offset-background"
                  />
                  <span className="text-sm text-foreground">{label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div>
            <ModelHarnessPicker
              model={effectiveModel}
              harness={harness}
              onModelChange={(model, row) => {
                setModelOverride(model === defaultModel ? '' : model);
                setPickedRow({ harness: row?.harness });
              }}
              groups={groups}
              modelLabel="Model"
            />
            {/* PAN-1048: no per-spawn override is set, so say which model is used. */}
            {!modelOverride && defaultModel && (
              <p className="mt-1 text-xs text-muted-foreground">Settings default ({defaultModel})</p>
            )}
            {!harnessDecision.allowed && <p className="mt-1 text-xs text-warning">{harnessDecision.reason}</p>}
          </div>

          <PlanEffortPicker effort={effort} onChange={setEffort} />
        </div>
      </details>
    </div>
  );
}
