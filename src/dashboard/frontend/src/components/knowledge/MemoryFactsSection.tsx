/**
 * PAN-7923: the curated memory facts that agents are told at launch, with links to the
 * evidence behind them, fed by `GET /api/memory/facts`. It renders above the Feature
 * registry in every state of the Knowledge page.
 */
import { useQuery } from '@tanstack/react-query';
import type { MemoryCitationView, MemoryFactsResponse, MemoryFactView } from '@overdeck/contracts';
import { openPath } from '../home/homeLinks';

type Store = MemoryFactsResponse['stores'][number];

const STORE_NAMES: Record<Store['scope'], string> = { project: 'This project', user: 'Operator', machine: 'This machine' };

async function fetchMemoryFacts(projectKey: string | null): Promise<MemoryFactsResponse> {
  const query = projectKey ? `?project=${encodeURIComponent(projectKey)}` : '';
  const response = await fetch(`/api/memory/facts${query}`, { credentials: 'include' });
  if (!response.ok) throw new Error(`Memory facts request failed (${response.status})`);
  const data = await response.json() as Partial<MemoryFactsResponse>;
  return { stores: Array.isArray(data.stores) ? data.stores : [], botFacts: data.botFacts ?? [] };
}

export function MemoryFactsSection({ projectKey }: { projectKey: string | null }) {
  const factsQuery = useQuery({
    queryKey: ['memory-facts', projectKey],
    queryFn: () => fetchMemoryFacts(projectKey),
    staleTime: 30_000,
    retry: false,
  });
  const botFacts = factsQuery.data?.botFacts ?? [];
  const stores = (factsQuery.data?.stores ?? []).filter((store) => store.facts.length > 0);

  return (
    <section className="rounded-lg bg-card p-6" aria-labelledby="memory-facts-title" data-testid="memory-facts-section">
      <h2 id="memory-facts-title" className="text-sm font-medium text-foreground">Memory facts</h2>
      <p className="mt-1 text-sm text-muted-foreground">What agents are told at launch, and where to check it.</p>

      <div className="mt-4">
        {factsQuery.isError ? (
          <p className="rounded-lg border border-border p-4 text-sm text-state-stuck">
            Memory facts could not be loaded. The rest of the page is still available.
          </p>
        ) : factsQuery.isLoading ? (
          <p className="rounded-lg border border-border p-4 text-sm text-muted-foreground">Loading memory facts…</p>
        ) : stores.length > 0 || botFacts.length > 0 ? (
          <div className="flex flex-col gap-6">
            {stores.map((store) => (
              <div key={store.scope} role="group" aria-label={STORE_NAMES[store.scope]}>
                <h3 className="text-xs font-medium text-muted-foreground">{STORE_NAMES[store.scope]}</h3>
                <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {store.facts.map((fact) => <FactRow key={fact.id} fact={fact} />)}
                </ul>
              </div>
            ))}
            {botFacts.length > 0 && (
              <div role="group" aria-label="Shared by bots">
                <h3 className="text-xs font-medium text-muted-foreground">Shared by bots</h3>
                <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {botFacts.map((fact) => (
                    <li key={fact.id} className="px-4 py-3">
                      <p className="whitespace-pre-wrap break-words text-sm text-foreground">{fact.text}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{fact.botName} tells this to everybody who may ask it about this project.</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">No memory facts yet.</p>
            <p className="mt-1">
              Add one with <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">pan memory add</code>.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

function FactRow({ fact }: { fact: MemoryFactView }) {
  const outdated = fact.citations.some(({ state }) => state === 'changed' || state === 'gone');
  return (
    <li className="px-4 py-3">
      <p className="text-sm text-foreground">{fact.description}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        <span className="break-all font-mono-ui">{fact.type}/{fact.id}</span>
        {outdated && <span className="ml-3 text-warning-foreground">May be out of date</span>}
      </p>
      {fact.citations.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label={`Evidence for ${fact.id}`}>
          {fact.citations.map((citation) => (
            <li key={citation.ref} className="min-w-0 break-all font-mono-ui"><CitationEntry citation={citation} /></li>
          ))}
        </ul>
      )}
    </li>
  );
}

function CitationEntry({ citation: { label, url, path } }: { citation: MemoryCitationView }) {
  if (url !== null) return <a href={url} target="_blank" rel="noreferrer" className="text-primary hover:underline">{label}</a>;
  if (path !== null) {
    return (
      <a
        href={path}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          openPath(path);
        }}
        className="text-primary hover:underline"
      >
        {label}
      </a>
    );
  }
  return <span className="text-muted-foreground">{label}</span>;
}
