/**
 * PAN-6396: the operator's corrections of the sequence (PAN-6394 routes):
 * dependencies, an issue's code areas and the catalog. Each write toasts its
 * outcome and refreshes the sequence. Undo is offered only when it restores
 * exactly what was there; a guess that was confirmed or dismissed has none,
 * because the write drops the sequencer's own copy.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

type DependencyAction = 'add' | 'dismiss' | 'remove';
type ZoneAction = 'add' | 'exclude' | 'clear';
export type ZoneCatalogEdit =
  | { action: 'create'; id: string; title: string; paths: string[] }
  | { action: 'update'; id: string; title?: string; paths?: string[] }
  | { action: 'delete'; id: string };

export interface SequenceEdits {
  pending: boolean;
  dependency: (edit: { from: string; to: string; action: DependencyAction }, said: string, undo?: DependencyAction) => Promise<boolean>;
  zone: (edit: { issueId: string; zone: string; action: ZoneAction }, said: string, undo?: ZoneAction) => Promise<boolean>;
  catalog: (edit: ZoneCatalogEdit, said: string) => Promise<boolean>;
}

async function send(path: string, body: unknown): Promise<string | null> {
  try {
    const res = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    if (res.ok) return null;
    const answer = await res.json().catch(() => null) as { error?: unknown } | null;
    return typeof answer?.error === 'string' ? answer.error : `HTTP ${res.status}`;
  } catch (cause) {
    return cause instanceof Error ? cause.message : 'the request failed';
  }
}

export function useSequenceEdits(project: string | null): SequenceEdits {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const write = async (path: string, body: unknown, said: string, undoBody?: unknown): Promise<boolean> => {
    setPending(true);
    const error = await send(path, body);
    setPending(false);
    if (error !== null) {
      toast.error(`Nothing changed: ${error}`);
      return false;
    }
    toast.success(said, undoBody === undefined ? undefined : {
      action: { label: 'Undo', onClick: () => { void write(path, undoBody, 'Undone'); } },
    });
    void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
    void queryClient.invalidateQueries({ queryKey: ['backlog-forecast'] });
    void queryClient.invalidateQueries({ queryKey: ['backlog-issue-state'] });
    return true;
  };
  return {
    pending,
    dependency: (edit, said, undo) => write('/api/backlog/sequence/dependency', edit, said, undo && { ...edit, action: undo }),
    zone: (edit, said, undo) => write('/api/backlog/sequence/zone-membership', edit, said, undo && { ...edit, action: undo }),
    catalog: (edit, said) => write('/api/backlog/sequence/zones', { ...edit, ...(project ? { project } : {}) }, said),
  };
}
