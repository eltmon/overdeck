/**
 * The Add-project dialog (PAN-4281 D11): one component that renders as a modal
 * over the app, or as the full `/projects/new` page.
 *
 * Steps: `start` chooses how to add the project; `clone` and `create` show the
 * shared `ProjectCreateForm` in that mode; `folder` picks a folder and reviews
 * what resolve found in it. Every create goes
 * through `POST /api/projects/resolve` then `POST /api/projects`, the one
 * create core. When an added project still needs something, a last step shows
 * it before `onCreated` runs (PAN-8059).
 */

import { useCallback, useId, useRef, useState } from 'react';
import { Modal } from '../../shared/Modal';
import { AddProjectStartStep } from './AddProjectStartStep.js';
import { AddProjectFormStep } from './AddProjectFormStep.js';
import { AddProjectFolderStep } from './AddProjectFolderStep.js';
import { AddProjectSetupStep } from './AddProjectSetupStep.js';
import { useAddProjectDialog, type AddProjectMode } from './addProjectDialogStore.js';
import type { CreatedProject } from './projectCreateTypes.js';

type Step = 'start' | 'clone' | 'create' | 'folder';

const STEP_FOR_MODE: Record<AddProjectMode, Step> = { clone: 'clone', new: 'create', existing: 'folder' };
const MODE_FOR_STEP = { clone: 'clone', create: 'new' } as const;

interface AddProjectDialogProps {
  variant: 'modal' | 'page';
  initialMode?: AddProjectMode;
  /** Prefills the clone step's Repository URL. */
  initialUrl?: string;
  /** Opens the folder step on this folder (PAN-5349). */
  initialPath?: string;
  onCreated: (project: CreatedProject) => void;
  onCancel: () => void;
}

export function AddProjectDialog({ variant, initialMode, initialUrl, initialPath, onCreated, onCancel }: AddProjectDialogProps) {
  const [step, setStep] = useState<Step>(initialMode ? STEP_FOR_MODE[initialMode] : 'start');
  // A running clone or batch keeps the modal open: closing it would stop
  // watching an operation the server is still carrying out.
  const [busy, setBusy] = useState(false);
  // The added projects while the last step shows what they still need.
  const [added, setAdded] = useState<CreatedProject[] | null>(null);
  const reported = useRef(false);
  const id = useId();
  const titleId = variant === 'modal' ? id : undefined;
  const backToStart = useCallback(() => setStep('start'), []);

  // The caller opens one project: the last one of a batch.
  const report = (projects: CreatedProject[]) => {
    const last = projects.at(-1);
    if (!last || reported.current) return;
    reported.current = true;
    onCreated(last);
  };
  const handleAdded = (projects: CreatedProject[]) => {
    if (projects.some((project) => project.setupGaps)) setAdded(projects);
    else report(projects);
  };

  const body =
    added ? (
      <AddProjectSetupStep
        titleId={titleId}
        projects={added}
        onDone={() => report(added)}
        onBusyChange={setBusy}
      />
    ) : step === 'start' ? (
      <AddProjectStartStep
        titleId={titleId}
        showGuide={variant === 'page'}
        onChoose={(mode) => setStep(STEP_FOR_MODE[mode])}
        onCreated={(project) => handleAdded([project])}
        onCancel={onCancel}
      />
    ) : step === 'folder' ? (
      <AddProjectFolderStep
        titleId={titleId}
        showGuide={variant === 'page'}
        initialPath={initialPath}
        onCreated={handleAdded}
        onChange={backToStart}
        onCancel={onCancel}
        onBusyChange={setBusy}
      />
    ) : (
      <AddProjectFormStep
        key={step}
        mode={MODE_FOR_STEP[step]}
        initialUrl={step === 'clone' ? initialUrl : undefined}
        titleId={titleId}
        onCreated={(project) => handleAdded([project])}
        onChange={backToStart}
        onCancel={onCancel}
        onBusyChange={setBusy}
      />
    );

  if (variant === 'page') {
    return <div className="h-full w-full overflow-y-auto bg-background">{body}</div>;
  }

  // Esc and the scrim close the modal only while no clone or batch runs. In the
  // last step the project exists, so closing reports it.
  return (
    <Modal title="Add a project" headless labelledBy={titleId} dismissible={!busy} onClose={added ? () => report(added) : onCancel}>
      {body}
    </Modal>
  );
}

/** The app-wide modal host: renders the dialog while the store says it is open. */
export function AddProjectDialogHost({ onCreated }: { onCreated: (project: CreatedProject) => void }) {
  const open = useAddProjectDialog((state) => state.open);
  const mode = useAddProjectDialog((state) => state.mode);
  const initialUrl = useAddProjectDialog((state) => state.initialUrl);
  const initialPath = useAddProjectDialog((state) => state.initialPath);
  const onCreatedExtra = useAddProjectDialog((state) => state.onCreatedExtra);
  const hide = useAddProjectDialog((state) => state.hide);
  if (!open) return null;
  return (
    <AddProjectDialog
      variant="modal"
      initialMode={mode}
      initialUrl={initialUrl}
      initialPath={initialPath}
      onCancel={hide}
      onCreated={(project) => {
        // Before hide(): the created handler reads the pending returnTo, and
        // hide() clears the caller's extra handler.
        onCreated(project);
        onCreatedExtra?.(project);
        hide();
      }}
    />
  );
}
