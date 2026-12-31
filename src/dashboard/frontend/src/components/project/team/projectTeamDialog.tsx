/**
 * The Team dialog (PRD PAN-2608 FR-3). Opened from the project Home header's Team button and from a
 * conversation's ⋯ menu, it shows ProjectTeamSection for one project in a Modal. Opening it never navigates, so
 * the current deck, conversation and issue stay where they are; the subtitle names the issue it was opened from, and
 * the Shared queue panel lists that issue first (PAN-6520 D-13).
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { Modal } from '../../shared/Modal';
import { ProjectTeamSection } from './ProjectTeamSection';

export interface ProjectTeamDialogTarget {
  projectKey: string;
  /** Display name for the title; the project key when absent. */
  projectName?: string | null;
  /** The issue the dialog was opened from, for the subtitle. */
  issueId: string | null;
}

interface ProjectTeamDialogStore {
  target: ProjectTeamDialogTarget | null;
  show: (target: ProjectTeamDialogTarget) => void;
  hide: () => void;
}

export const useProjectTeamDialog = create<ProjectTeamDialogStore>((set) => ({
  target: null,
  show: (target) => set({ target }),
  hide: () => set({ target: null }),
}));

/** Mounted once in main.tsx beside ShareDialogHost. */
export function ProjectTeamDialogHost() {
  const target = useProjectTeamDialog((s) => s.target);
  const hide = useProjectTeamDialog((s) => s.hide);
  const open = target !== null;
  // PAN-7826: a settings link in the dialog shows the settings behind it. A step in the history that stays on
  // the page keeps the dialog: the phone's sheet makes one after it opened the dialog (PAN-8340).
  useEffect(() => {
    if (!open) return;
    const address = window.location.href;
    const onPopState = () => {
      if (window.location.href !== address) hide();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [open, hide]);
  if (!target) return null;
  return (
    <Modal
      key={target.projectKey}
      title={`Team · ${target.projectName || target.projectKey}`}
      description={target.issueId ? `Opened from ${target.issueId}` : undefined}
      size="wide"
      onClose={hide}
    >
      <ProjectTeamSection projectKey={target.projectKey} issueId={target.issueId} />
    </Modal>
  );
}
