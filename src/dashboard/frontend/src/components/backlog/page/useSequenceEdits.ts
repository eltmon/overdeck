/**
 * PAN-6396: the operator's corrections of the sequence (PAN-6394 routes):
 * dependencies, an issue's code areas and the catalog. Each write toasts its
 * outcome and refreshes the sequence. Undo is offered only for the operator's
 * own entries. Dismissing or confirming the sequencer's entry drops its copy,
 * so there is nothing to restore it from.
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

type Outcome = { kind: 'done' } | { kind: 'refused'; error: string } | { kind: 'unknown' };

/** `unknown`: no answer arrived, so the server may have written the change. */
async function send(path: string, body: unknown): Promise<Outcome> {
  try {
    const res = await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    if (res.ok) return { kind: 'done' };
    const answer = await res.json().catch(() => null) as { error?: unknown } | null;
    return { kind: 'refused', error: typeof answer?.error === 'string' ? answer.error : `HTTP ${res.status}` };
  } catch {
    return { kind: 'unknown' };
  }
}

export function useSequenceEdits(project: string | null): SequenceEdits {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const write = async (path: string, body: unknown, said: string, undoBody?: unknown): Promise<boolean> => {
    setPending(true);
    const outcome = await send(path, body);
    setPending(false);
    if (outcome.kind === 'refused') {
      toast.error(`Nothing changed: ${outcome.error}`);
      return false;
    }
    if (outcome.kind === 'unknown') toast.error('The server did not answer, so the change may or may not be saved. The page reads the backlog again; check it before you repeat the change.');
    else toast.success(said, undoBody === undefined ? undefined : {
      action: { label: 'Undo', onClick: () => { void write(path, undoBody, 'Undone'); } },
    });
    void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
    void queryClient.invalidateQueries({ queryKey: ['backlog-forecast'] });
    void queryClient.invalidateQueries({ queryKey: ['backlog-issue-state'] });
    return outcome.kind === 'done';
  };
  return {
    pending,
    dependency: (edit, said, undo) => write('/api/backlog/sequence/dependency', edit, said, undo && { ...edit, action: undo }),
    zone: (edit, said, undo) => write('/api/backlog/sequence/zone-membership', edit, said, undo && { ...edit, action: undo }),
    catalog: (edit, said) => write('/api/backlog/sequence/zones', { ...edit, ...(project ? { project } : {}) }, said),
  };
}
