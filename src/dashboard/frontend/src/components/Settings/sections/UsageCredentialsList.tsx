/**
 * PAN-6055 (WI-23, D-1, D-3): Settings → Usage "Provider keys". One row per
 * provider whose usage needs a key or token the operator saves: whether one
 * is saved, a password field and Save, and Remove when saved. A saved value
 * goes to the usage credential store through its own admin route and is
 * never shown again; the field is cleared after Save. The z.ai row also
 * picks the z.ai or bigmodel host (a settings field, `usage.zai_site`).
 */
import type { PlanUsageSetup, PlanUsageSetupProvider } from '@overdeck/contracts';
import { useState } from 'react';

import { Button } from '../../primitives/Button';
import { deleteUsageCredential, saveUsageCredential } from './usageSetupApi';

type ZaiSite = 'z.ai' | 'bigmodel';

function CredentialRow({ provider, onSetup, zaiSite, onZaiSite }: {
  provider: PlanUsageSetupProvider;
  onSetup: (setup: PlanUsageSetup) => void;
  zaiSite: ZaiSite;
  onZaiSite: (site: ZaiSite) => void;
}) {
  const credential = provider.credential!;
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (request: Promise<PlanUsageSetup>) => {
    setBusy(true);
    setError(null);
    request.then(onSetup, (err: Error) => setError(err.message)).finally(() => setBusy(false));
  };
  const save = () => {
    const typed = value.trim();
    setValue('');
    if (typed) run(saveUsageCredential(credential.id, typed));
  };
  const inputId = `usage-credential-${credential.id}`;
  return (
    <div className="border-t border-border py-2 first:border-t-0" data-testid={`usage-credential-${credential.id}`}>
      <div className="flex items-center gap-2 text-xs">
        <label htmlFor={inputId} className="font-medium text-foreground">{credential.label}</label>
        <span className="text-muted-foreground">{credential.set ? 'Saved' : 'Not set'}</span>
        {provider.id === 'zai' && (
          <div role="radiogroup" aria-label="z.ai host" className="ml-auto inline-flex rounded-md border border-border p-0.5">
            {(['z.ai', 'bigmodel'] as const).map((site) => (
              <button
                key={site}
                type="button"
                role="radio"
                aria-checked={zaiSite === site}
                className={`rounded px-2 py-0.5 ${zaiSite === site ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
                onClick={() => onZaiSite(site)}
              >
                {site === 'z.ai' ? 'z.ai' : 'bigmodel.cn'}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="text-[11.5px] text-muted-foreground">{credential.help}</p>
      <div className="mt-1.5 flex items-center gap-2">
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 font-mono-ui text-xs"
          placeholder={credential.set ? 'Replace the saved value' : 'Paste here'}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') save(); }}
        />
        <Button variant="primary" size="sm" disabled={busy || value.trim() === ''} onClick={save}>Save</Button>
        {credential.set && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => run(deleteUsageCredential(credential.id))}>Remove</Button>
        )}
      </div>
      {error && <p className="mt-1 text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}

export function UsageCredentialsList({ setup, onSetup, zaiSite, onZaiSite }: {
  setup: PlanUsageSetup;
  onSetup: (setup: PlanUsageSetup) => void;
  zaiSite: ZaiSite;
  onZaiSite: (site: ZaiSite) => void;
}) {
  const rows = setup.providers.filter((provider) => provider.credential !== null);
  return (
    <div className="list-row rounded-lg px-4 py-3" data-testid="usage-credentials-list">
      <span className="text-sm font-medium text-foreground">Provider keys</span>
      <p className="text-xs text-muted-foreground mt-0.5">Saved in Overdeck&apos;s usage credential store on this machine, never in config.yaml. Saving a key allows that provider&apos;s usage access.</p>
      <div className="mt-1 flex flex-col">
        {rows.map((provider) => (
          <CredentialRow key={provider.id} provider={provider} onSetup={onSetup} zaiSite={zaiSite} onZaiSite={onZaiSite} />
        ))}
      </div>
    </div>
  );
}
