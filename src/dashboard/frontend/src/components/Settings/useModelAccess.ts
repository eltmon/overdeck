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

/**
 * `enabled`: a picker asks only while it is open, so the first page sends no request (PAN-8570). The answer
 * hardly changes, and the phone app reads its other queries again each minute.
 */
export function useUnavailableModels(enabled = true): UnavailableModels {
  const client = useContext(QueryClientContext);
  const { data } = useQuery(
    { queryKey: ['settings', 'model-access'], queryFn: fetchUnavailableModels, enabled: enabled && Boolean(client), staleTime: 5 * 60_000, refetchInterval: false, retry: false },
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

/** The `<option>` of a model in a list of every provider. The stored model stays enabled, so the select shows it. */
export function unavailableOption(model: { id: string; name: string }, unavailable: UnavailableModels, stored: string | undefined): { label: string; disabled: boolean } {
  const why = unavailable[model.id];
  return why ? { label: `${model.name} — ${why}`, disabled: model.id !== stored } : { label: model.name, disabled: false };
}
