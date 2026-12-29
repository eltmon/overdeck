/**
 * PAN-6055 (WI-23, D-4): Settings → Usage "Usage access per agent". One row
 * per provider whose collector reads something (Antigravity too since PAN-6434,
 * which runs agy usage): what it reads, and Allow / Don't allow. A provider that was
 * never asked shows neither, with "Not asked yet".
 */
import type { PlanUsageSetup } from '@overdeck/contracts';
import { useState } from 'react';

import { setUsageAccess } from './usageSetupApi';

export function UsageAccessList({ setup, onSetup }: { setup: PlanUsageSetup; onSetup: (setup: PlanUsageSetup) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const rows = setup.providers.filter((provider) => provider.reads !== null);
  const choose = (id: string, access: 'allowed' | 'denied') => {
    setBusy(id);
    setError(null);
    setUsageAccess(id, access).then(onSetup, (err: Error) => setError(err.message)).finally(() => setBusy(null));
  };
  return (
    <div id="usage-access" className="list-row rounded-lg px-4 py-3 scroll-mt-4" data-testid="usage-access-list">
      <span className="text-sm font-medium text-foreground">Usage access per agent</span>
      <p className="text-xs text-muted-foreground mt-0.5">Overdeck reads these from each agent, system-wide. Pick which agents to allow.</p>
      <div className="mt-2 flex flex-col">
        {rows.map((provider) => (
          <div key={provider.id} className="flex flex-wrap items-center gap-3 border-t border-border py-1.5 text-xs first:border-t-0" data-testid={`usage-access-${provider.id}`}>
            <span className="flex-1 text-foreground @lg:w-28 @lg:flex-none">{provider.name}</span>
            <span className="order-last min-w-0 basis-full text-muted-foreground @lg:order-none @lg:flex-1 @lg:basis-0 @lg:truncate">{provider.reads}</span>
            {provider.access === 'ask' && <span className="text-muted-foreground">Not asked yet</span>}
            <div role="radiogroup" aria-label={`${provider.name} usage access`} className="inline-flex shrink-0 rounded-md border border-border p-0.5">
              {(['allowed', 'denied'] as const).map((access) => (
                <button
                  key={access}
                  type="button"
                  role="radio"
                  aria-checked={provider.access === access}
                  disabled={busy === provider.id}
                  className={`rounded px-2 py-0.5 ${provider.access === access ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
                  onClick={() => choose(provider.id, access)}
                >
                  {access === 'allowed' ? 'Allow' : "Don't allow"}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      {error && <p className="mt-1.5 text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}
