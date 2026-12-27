/**
 * ProjectRename — the project line's name field (PAN-7480; it was the Issues
 * heading's). Enter or leaving the field saves, Escape cancels, and an error
 * keeps the field and the draft.
 */

import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export function ProjectRename({ projectKey, name, onClose, onRenamed }: {
  projectKey: string;
  name: string;
  onClose: () => void;
  onRenamed: (name: string) => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(name);
  // Enter and Escape are followed by a blur, which must not save again.
  const settledRef = useRef(false);

  const rename = useMutation({
    mutationFn: async (newName: string) => {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectKey)}/rename`, {
        method: 'POST',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ name: newName }),
      });
      const data = await response.json().catch(() => null) as { name?: string; error?: string } | null;
      if (!response.ok) throw new Error(data?.error || 'Failed to rename project');
      return data?.name ?? newName;
    },
    onSuccess: async (saved) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['command-deck-projects'] }),
        queryClient.invalidateQueries({ queryKey: ['registered-projects'] }),
        queryClient.invalidateQueries({ queryKey: ['session-trees'] }),
      ]);
      onRenamed(saved);
      onClose();
    },
    onError: () => { settledRef.current = false; },
  });

  const save = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    if (draft === name) onClose();
    else rename.mutate(draft);
  };

  return (
    <span className="block min-w-0 flex-1">
      <input
        autoFocus
        aria-label={`Rename ${name}`}
        data-testid="project-rename"
        value={draft}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setDraft(event.target.value);
          rename.reset();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') save();
          if (event.key === 'Escape') {
            // Not the drawer's Escape too.
            event.preventDefault();
            settledRef.current = true;
            onClose();
          }
        }}
        onBlur={save}
        className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
      />
      {rename.error && <span role="alert" className="mt-1 block text-xs text-destructive">{rename.error.message}</span>}
    </span>
  );
}
