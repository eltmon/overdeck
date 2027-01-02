/** PAN-8319: "Show the files" in the simple conversation: the list of PAN-8318 in its place, without a window. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ThingFiles as Answer } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import { ThingFiles } from '../../chat/ThingFiles';
import { SIMPLE_BUTTON } from './simpleButtons';

async function fetchFiles(name: string, signal: AbortSignal): Promise<Answer> {
  const response = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}/files`, { signal });
  if (!response.ok) throw new Error(`GET files failed: ${response.status}`);
  return response.json();
}

/** `version`: of the thing, so the list follows a change. */
export function useShownFiles(name: string, version: string) {
  const [open, setOpen] = useState(false);
  const { data, isError } = useQuery({
    queryKey: ['thing-files', name, version],
    queryFn: ({ signal }) => fetchFiles(name, signal),
    enabled: open,
  });
  return {
    button: (
      <button type="button" className={SIMPLE_BUTTON} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide the files' : 'Show the files'}
      </button>
    ),
    list: open && (data || isError) && (
      <div className="w-full rounded-md border border-border bg-card px-4 py-3.5">
        {data ? <ThingFiles list={data} /> : <p role="alert">Overdeck could not read the files. Try again.</p>}
      </div>
    ),
  };
}
