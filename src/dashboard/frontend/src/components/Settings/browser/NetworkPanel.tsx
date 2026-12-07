/**
 * Settings → Browser → Network (PAN-6047 WI-18b, §5.10, D-21): `browser.network`. Each change
 * saves at once through `PUT /api/browser/settings` with a partial `network`. The machine
 * checklists list the linked machines `GET /api/fleet/machines` reports (this machine excluded).
 */
import type { BrowserLinkedRouting, BrowserNetworkSettings } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Toggle } from '../Shared/Toggle';
import { Segmented } from './Segmented';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';

const CONTROL_CLASS = 'h-8 min-w-48 rounded-md border border-border bg-background px-2.5 text-sm text-foreground';

const ROUTING: ReadonlyArray<{ value: BrowserLinkedRouting; label: string }> = [
  { value: 'linked', label: 'That machine' },
  { value: 'local', label: 'This machine' },
];

interface FleetMachine {
  readonly environmentId: string;
  readonly label: string;
  readonly thisMachine?: boolean;
}

async function fetchLinkedMachines(): Promise<FleetMachine[]> {
  const response = await fetch('/api/fleet/machines', { credentials: 'include' });
  if (!response.ok) return [];
  const body = (await response.json().catch(() => [])) as unknown;
  return Array.isArray(body) ? (body as FleetMachine[]).filter((machine) => machine.thisMachine !== true) : [];
}

function Row({ label, help, children }: { label: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function MachineChecklist({
  label,
  machines,
  checked,
  onChange,
}: {
  label: string;
  machines: readonly FleetMachine[];
  checked: readonly string[];
  onChange: (next: string[]) => void;
}) {
  if (machines.length === 0) return <p className="pb-3 text-xs text-muted-foreground">No linked machines.</p>;
  return (
    <fieldset className="pb-3">
      <legend className="text-xs text-muted-foreground">{label}</legend>
      <ul className="mt-1 space-y-1">
        {machines.map((machine) => (
          <li key={machine.environmentId}>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={checked.includes(machine.environmentId)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...checked, machine.environmentId]
                      : checked.filter((environmentId) => environmentId !== machine.environmentId),
                  )
                }
              />
              {machine.label}
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

function NetworkPanelForm({ initial }: { initial: BrowserNetworkSettings }) {
  const write = useWriteBrowserSettings();
  const [draft, setDraft] = useState<BrowserNetworkSettings>(initial);
  const machines = useQuery({ queryKey: ['fleet', 'machines', 'browser-network'], queryFn: fetchLinkedMachines, staleTime: 30_000 });
  const linked = machines.data ?? [];

  const save = (patch: Partial<Omit<BrowserNetworkSettings, 'upstreamProxy'>> & { upstreamProxy?: Partial<BrowserNetworkSettings['upstreamProxy']> }) => {
    setDraft((current) => ({ ...current, ...patch, upstreamProxy: { ...current.upstreamProxy, ...patch.upstreamProxy } }));
    write.mutate({ network: patch });
  };

  return (
    <div>
      <Row label="Find dev servers" help="Lists the servers running on this machine and on linked machines in the new-tab page and the address bar.">
        <Toggle ariaLabel="Find dev servers" checked={draft.portDiscovery} disabled={write.isPending} onChange={(portDiscovery) => save({ portDiscovery })} />
      </Row>
      <Row label="Open dev servers at *.preview.localhost names" help="Each workspace's servers get their own address, so their cookies stay apart.">
        <Toggle
          ariaLabel="Open dev servers at *.preview.localhost names"
          checked={draft.localhostLabels}
          disabled={write.isPending}
          onChange={(localhostLabels) => save({ localhostLabels })}
        />
      </Row>
      <Row label="Linked-machine workspaces browse through" help="Where tabs of a workspace on a linked machine send their traffic.">
        <Segmented
          label="Linked-machine workspaces browse through"
          value={draft.linkedRouting}
          options={ROUTING}
          onChange={(linkedRouting) => save({ linkedRouting })}
          disabled={write.isPending}
        />
      </Row>
      <MachineChecklist
        label="Always browse from this machine for"
        machines={linked}
        checked={draft.linkedRoutingExceptions}
        onChange={(linkedRoutingExceptions) => save({ linkedRoutingExceptions })}
      />
      <Row label="Let agents on linked machines use this browser">
        <Toggle ariaLabel="Let agents on linked machines use this browser" checked={draft.remoteAgents} disabled={write.isPending} onChange={(remoteAgents) => save({ remoteAgents })} />
      </Row>
      <MachineChecklist
        label="Never for"
        machines={linked}
        checked={draft.remoteAgentsExceptions}
        onChange={(remoteAgentsExceptions) => save({ remoteAgentsExceptions })}
      />
      <Row label="Upstream proxy for other machines' tabs" help="Used when another machine browses through this one. Empty: HTTPS_PROXY / ALL_PROXY.">
        <div className="flex flex-col gap-2">
          <input
            aria-label="Upstream proxy URL"
            className={`${CONTROL_CLASS} w-80`}
            value={draft.upstreamProxy.url}
            placeholder="http://proxy.example:3128"
            onChange={(event) => setDraft((current) => ({ ...current, upstreamProxy: { ...current.upstreamProxy, url: event.target.value } }))}
            onBlur={(event) => save({ upstreamProxy: { url: event.target.value.trim() } })}
          />
          <input
            aria-label="Upstream proxy bypass list"
            className={`${CONTROL_CLASS} w-80`}
            value={draft.upstreamProxy.bypass}
            placeholder="localhost;*.internal"
            onChange={(event) => setDraft((current) => ({ ...current, upstreamProxy: { ...current.upstreamProxy, bypass: event.target.value } }))}
            onBlur={(event) => save({ upstreamProxy: { bypass: event.target.value.trim() } })}
          />
        </div>
      </Row>
      <Row
        label="Let paired phones open dev servers natively"
        help="Open on this device loads a dev server on this machine's localhost in the phone app's own browser. It reaches this machine's loopback only."
      >
        <Toggle
          ariaLabel="Let paired phones open dev servers natively"
          checked={draft.phoneTunnel}
          disabled={write.isPending}
          onChange={(phoneTunnel) => save({ phoneTunnel })}
        />
      </Row>
      {write.error && <p className="text-xs text-destructive">{write.error.message}</p>}
    </div>
  );
}

export function NetworkPanel() {
  const settings = useBrowserSettings();
  const network = settings.data?.network;
  if (!network) {
    return settings.error ? <p className="text-xs text-destructive">{settings.error.message}</p> : <p className="text-xs text-muted-foreground">Loading…</p>;
  }
  return <NetworkPanelForm key={JSON.stringify(network)} initial={network} />;
}
