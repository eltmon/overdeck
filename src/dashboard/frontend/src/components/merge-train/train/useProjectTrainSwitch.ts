/**
 * One project's Train switch (PAN-4753 WI-10; moved out of ProjectTrainCard
 * for PAN-6397 so the Home merge-train line shares it). `on` shows the
 * pending value until the confirmed value is in the cache (PAN-5363).
 */
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { postJson } from '../mergeTrainApi';
import type { BoardProject } from './boardTypes';
import { useApplyProjectTrainWrite, type ProjectTrainWrite } from './useMergeTrainBoard';

export interface ProjectTrainSwitch {
  on: boolean;
  pending: boolean;
  set: (on: boolean) => void;
}

export function useProjectTrainSwitch(project: BoardProject): ProjectTrainSwitch {
  const applyTrainWrite = useApplyProjectTrainWrite();
  const trainSwitch = useMutation({
    mutationFn: (on: boolean) => postJson<ProjectTrainWrite>(
      `/api/projects/${encodeURIComponent(project.projectKey)}/merge-train`,
      { value: on ? null : 'disabled' },
    ),
    // Returned, so the switch shows `variables` until the confirmed value is in the cache (PAN-5363).
    onSuccess: (write) => applyTrainWrite(project.projectKey, write),
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Could not change the merge train'),
  });

  const on = trainSwitch.isPending && trainSwitch.variables !== undefined
    ? trainSwitch.variables
    : project.override !== 'disabled';
  return { on, pending: trainSwitch.isPending, set: (next) => trainSwitch.mutate(next) };
}
