/**
 * Which beta models the saved key does not offer (PAN-8565), and how a picker
 * says it. Not in modelCatalog.ts: the mobile app loads that file.
 */
import { useContext } from 'react';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import type { ModelDef } from './modelCatalog';

/** Model id → why the saved key cannot run it. */
export type UnavailableModels = Readonly<Record<string, string>>;

const NONE: UnavailableModels = {};
/** Stands in where there is no QueryClient (isolated component renders); it never fetches. */
const detached = new QueryClient();

async function fetchUnavailableModels(): Promise<UnavailableModels> {
  const res = await fetch('/api/settings/model-access');
  if (!res.ok) throw new Error(`model access: HTTP ${res.status}`);
  const body = await res.json() as { unavailable?: UnavailableModels };
  return body.unavailable ?? NONE;
}

export function useUnavailableModels(): UnavailableModels {
  const client = useContext(QueryClientContext);
  const { data } = useQuery(
    { queryKey: ['settings', 'model-access'], queryFn: fetchUnavailableModels, enabled: Boolean(client), staleTime: 5 * 60_000, retry: false },
    client ?? detached,
  );
  return data ?? NONE;
}

/** The label and state of a model's `<option>`. */
export function accessOption(model: ModelDef, unavailable: UnavailableModels): { label: string; disabled: boolean } {
  if (unavailable[model.id]) {
    const why = model.accessNote ? `. ${model.accessNote}` : '';
    return { label: `${model.name} — not available for this key${why}`, disabled: true };
  }
  return { label: model.accessNote ? `${model.name} — ${model.accessNote}` : model.name, disabled: false };
}
