/**
 * PAN-6055 (WI-24, FR-5): Settings → Usage "Usage-limit sources". The local
 * CLIProxy (read-only, when it pools accounts), then each configured hub or
 * HTTP quota source with its own status, Remove (confirmed inline), and the
 * Add hub / Add HTTP source dialog.
 */
import type { PlanUsageSetup, PlanUsageSetupSource } from '@overdeck/contracts';
import { Cable, Globe, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { Button } from '../../primitives/Button';
import { AddUsageSourceDialog, type UsageSourceKind } from './AddUsageSourceDialog';
import { removeUsageSource } from './usageSetupApi';

const LOCAL_CLIPROXY_URL = 'http://127.0.0.1:8317';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function SourceRow({ source, onSetup }: { source: PlanUsageSetupSource; onSetup: (setup: PlanUsageSetup) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const Icon = source.kind === 'hub' ? Cable : Globe;
  const remove = () => {
    setError(null);
    removeUsageSource(source.id).then(onSetup, (err: Error) => setError(err.message));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border py-1.5 text-xs first:border-t-0" data-testid={`usage-source-${source.id}`}>
      <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      <span className="text-foreground">{source.label ?? hostOf(source.url)}</span>
      <span className="font-mono-ui text-muted-foreground">{source.url}</span>
      <span className="text-muted-foreground">{source.kind === 'hub' ? `CLI Proxy · ${source.accounts} accounts` : 'HTTP quota source'}</span>
      {source.status === 'error' && source.error && (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <TriangleAlert className="h-3 w-3" aria-hidden />
          {source.error}
        </span>
      )}
      <span className="ml-auto inline-flex items-center gap-1.5">
        {confirming ? (
          <>
            <span className="text-muted-foreground">Remove?</span>
            <button type="button" className="text-foreground hover:underline" onClick={remove}>Yes</button>
            <button type="button" className="text-muted-foreground hover:underline" onClick={() => setConfirming(false)}>No</button>
          </>
        ) : (
          <button type="button" className="text-muted-foreground hover:underline" onClick={() => setConfirming(true)}>Remove</button>
        )}
      </span>
      {error && <p className="w-full text-destructive" role="alert">{error}</p>}
    </div>
  );
}

export function UsageSourcesList({ setup, onSetup }: { setup: PlanUsageSetup; onSetup: (setup: PlanUsageSetup) => void }) {
  const snapshot = useDashboardStore(selectPlanUsage);
  const [adding, setAdding] = useState<UsageSourceKind | null>(null);
  const localAccounts = snapshot?.providers.flatMap((provider) => provider.accounts).filter((account) => account.key.includes(':pool:')).length ?? 0;
  return (
    <div className="list-row rounded-lg px-4 py-3" data-testid="usage-sources-list">
      <span className="text-sm font-medium text-foreground">Usage-limit sources</span>
      <p className="text-xs text-muted-foreground mt-0.5">A CLIProxy hub reports the quota of every Codex, Claude and Grok account it pools. An HTTP source returns quota JSON.</p>
      <div className="mt-2 flex flex-col">
        {localAccounts > 0 && (
          <div className="flex items-center gap-2 py-1.5 text-xs" data-testid="usage-source-local">
            <Cable className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            <span className="text-foreground">Local CLIProxy</span>
            <span className="font-mono-ui text-muted-foreground">{LOCAL_CLIPROXY_URL}</span>
            <span className="text-muted-foreground">CLI Proxy · {localAccounts} accounts</span>
          </div>
        )}
        {setup.sources.map((source) => <SourceRow key={source.id} source={source} onSetup={onSetup} />)}
      </div>
      <div className="mt-2 flex gap-2">
        <Button variant="ghost" size="sm" onClick={() => setAdding('hub')}><Plus className="mr-1 h-3.5 w-3.5" aria-hidden />Add hub</Button>
        <Button variant="ghost" size="sm" onClick={() => setAdding('http')}><Plus className="mr-1 h-3.5 w-3.5" aria-hidden />Add HTTP source</Button>
      </div>
      {adding && <AddUsageSourceDialog kind={adding} onClose={() => setAdding(null)} onSetup={onSetup} />}
    </div>
  );
}
