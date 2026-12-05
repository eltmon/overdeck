/**
 * PAN-6033 (FR-15, D-2) — the Feature registry: feature ownership across
 * issues, workspaces and agents, fed by `GET /api/registry/features`. It
 * lived on Advanced Home as "Knowledge Registry"; it now renders at the end of
 * the Knowledge page in every state of that page. Home's Memory activity shows
 * the entry count and links here.
 */
import { useQuery } from '@tanstack/react-query';
import type { FeatureRegistryEntry } from '@overdeck/contracts';

interface FeatureRegistryResponse {
  entries: FeatureRegistryEntry[];
}

export const FEATURE_REGISTRY_QUERY_KEY = ['feature-registry'] as const;

export async function fetchFeatureRegistry(): Promise<FeatureRegistryEntry[]> {
  const response = await fetch('/api/registry/features');
  if (!response.ok) throw new Error(`Registry request failed (${response.status})`);
  const data = await response.json() as Partial<FeatureRegistryResponse>;
  return Array.isArray(data.entries) ? data.entries : [];
}

export function FeatureRegistrySection() {
  const registryQuery = useQuery({
    queryKey: FEATURE_REGISTRY_QUERY_KEY,
    queryFn: fetchFeatureRegistry,
    staleTime: 30_000,
    retry: false,
  });

  return (
    <section className="rounded-lg bg-card p-6" aria-labelledby="feature-registry-title" data-testid="feature-registry-section">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="feature-registry-title" className="text-sm font-medium text-foreground">Feature registry</h2>
          <p className="mt-1 text-sm text-muted-foreground">Feature ownership across issues, workspaces, and agents.</p>
        </div>
        {registryQuery.isFetching && !registryQuery.isLoading && (
          <span className="text-xs text-muted-foreground">Refreshing</span>
        )}
      </div>

      <div className="mt-4">
        {registryQuery.isError ? (
          <p className="rounded-lg border border-border p-4 text-sm text-state-stuck-foreground">
            Feature registry could not be loaded. The rest of the page is still available.
          </p>
        ) : registryQuery.isLoading ? (
          <p className="rounded-lg border border-border p-4 text-sm text-muted-foreground">Loading registry entries…</p>
        ) : registryQuery.data && registryQuery.data.length > 0 ? (
          <FeatureRegistryTable entries={registryQuery.data} />
        ) : (
          <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">No features are registered yet.</p>
            <p className="mt-1">
              Add one with <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">pan registry tag &lt;issueId&gt; &lt;feature&gt;</code>. Automatic classification will populate future entries as issue and workspace lifecycle wiring lands.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

function FeatureRegistryTable({ entries }: { entries: FeatureRegistryEntry[] }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-border text-sm">
          <thead className="list-group-bar text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-2 font-medium">Feature</th>
              <th scope="col" className="px-4 py-2 font-medium">Issue</th>
              <th scope="col" className="px-4 py-2 font-medium">Workspace</th>
              <th scope="col" className="px-4 py-2 font-medium">Agent</th>
              <th scope="col" className="px-4 py-2 font-medium">Status</th>
              <th scope="col" className="px-4 py-2 font-medium">Updated</th>
              <th scope="col" className="px-4 py-2 font-medium">Tags</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border bg-card">
            {entries.map((entry) => (
              <tr key={entry.featureId}>
                <td className="px-4 py-3 font-medium text-foreground">{entry.featureName}</td>
                <td className="px-4 py-3 font-mono-ui text-xs text-muted-foreground">{entry.owningIssueId ?? '—'}</td>
                <td className="px-4 py-3 font-mono-ui text-xs text-muted-foreground">{entry.owningWorkspaceId ?? '—'}</td>
                <td className="px-4 py-3 font-mono-ui text-xs text-muted-foreground">{entry.owningAgentId ?? '—'}</td>
                <td className="px-4 py-3 text-xs text-muted-foreground">{entry.status}</td>
                <td className="px-4 py-3 text-xs text-muted-foreground">{formatUpdatedAt(entry.updatedAt)}</td>
                <td className="px-4 py-3 text-xs text-muted-foreground">{entry.tags.length > 0 ? entry.tags.join(', ') : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}
