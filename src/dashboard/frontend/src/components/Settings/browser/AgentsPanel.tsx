/**
 * Settings → Browser → Agents & memory (PAN-6042 §5.11, design state 48; Orca ORCA-56, t3code
 * T3-36/T3-47): whether agents may drive the server browser, per-project overrides, which
 * private addresses agents may load, and the managed-policy lock. Writes `browser.agent_access`
 * in config.yaml through `PUT /api/browser/agent-access`; a change applies to the next call.
 */
import type { BrowserAgentPrivateNetwork } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { fetchRegisteredProjects } from '../../CommandDeck/UnknownProjectState';
import { Toggle } from '../Shared/Toggle';
import { useAgentAccessSettings, useWriteAgentAccess } from './agentAccessApi';
import { CapturesSection } from './CapturesSection';
import { Segmented } from './Segmented';

const CONTROL_CLASS = 'h-8 min-w-48 rounded-md border border-border bg-background px-2.5 text-sm text-foreground';

const NETWORK_OPTIONS: ReadonlyArray<{ value: BrowserAgentPrivateNetwork; label: string }> = [
  { value: 'loopback', label: 'Dev servers on this machine only' },
  { value: 'all', label: 'All private addresses' },
  { value: 'none', label: 'None' },
];

const ON_OFF = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
] as const;

export function AgentsPanel() {
  const { data, error } = useAgentAccessSettings();
  const write = useWriteAgentAccess();
  const { data: projects = [] } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const [adding, setAdding] = useState('');
  const policy = data?.policy ?? null;
  const locked = policy?.lockedAgentAccess !== null && policy?.lockedAgentAccess !== undefined;
  const overrides = Object.entries(data?.projects ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const available = projects.filter((project) => !(project.key in (data?.projects ?? {})));
  const nameOf = (key: string) => projects.find((project) => project.key === key)?.name ?? key;
  const busy = !data || write.isPending;
  return (
    <div>
      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Let agents use the browser</span>
          <p className="text-xs text-muted-foreground mt-0.5">
            Agents read and drive the same tabs you see. Takes effect on their next browser call.
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            Agents can read notes you have not sent yet (<code>browser_annotations</code>, <code>pan browser annotations</code>).
          </p>
          {locked ? (
            <p className="text-xs text-muted-foreground mt-0.5" data-agent-access-lock>
              Set by {policy!.organization}
              {policy!.supportUrl ? (
                <>
                  {' · '}
                  <a className="underline" href={policy!.supportUrl} target="_blank" rel="noreferrer">
                    Support
                  </a>
                </>
              ) : null}
            </p>
          ) : null}
          {policy?.invalid ? <p className="text-xs text-destructive mt-0.5">{policy.invalid}</p> : null}
        </div>
        <Toggle
          ariaLabel="Let agents use the browser"
          checked={data?.enabled ?? false}
          disabled={busy}
          locked={locked}
          onChange={(enabled) => write.mutate({ enabled })}
        />
      </div>

      <div className="py-3">
        <span className="text-sm font-medium text-foreground">Per-project overrides</span>
        <p className="text-xs text-muted-foreground mt-0.5">A project here ignores the switch above.</p>
        <ul className="mt-2 space-y-1">
          {overrides.map(([key, on]) => (
            <li key={key} className="flex items-center justify-between gap-3" data-agent-access-project={key}>
              <span className="min-w-0 truncate text-sm text-foreground">{nameOf(key)}</span>
              <span className="flex items-center gap-2">
                <Segmented
                  label={`Agents in ${nameOf(key)}`}
                  value={on ? 'on' : 'off'}
                  options={ON_OFF}
                  disabled={busy}
                  onChange={(value) => write.mutate({ projects: { [key]: value === 'on' } })}
                />
                <button type="button" className="text-xs text-muted-foreground underline" disabled={busy} onClick={() => write.mutate({ projects: { [key]: null } })}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
        {available.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select aria-label="Project" className={CONTROL_CLASS} value={adding} onChange={(event) => setAdding(event.target.value)}>
              <option value="">Choose a project</option>
              {available.map((project) => (
                <option key={project.key} value={project.key}>
                  {project.name ?? project.key}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={CONTROL_CLASS}
              disabled={busy || adding === ''}
              onClick={() => {
                // A new override starts opposite to the switch, which is why it is added.
                write.mutate({ projects: { [adding]: !(data?.enabled ?? true) } });
                setAdding('');
              }}
            >
              Add project override
            </button>
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Private network</span>
          <p className="text-xs text-muted-foreground mt-0.5">Agents can never open Overdeck's own dashboard or control ports.</p>
        </div>
        <select
          aria-label="Private network"
          className={CONTROL_CLASS}
          value={data?.privateNetwork ?? 'loopback'}
          disabled={busy}
          onChange={(event) => write.mutate({ privateNetwork: event.target.value as BrowserAgentPrivateNetwork })}
        >
          {NETWORK_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {(error ?? write.error) && <p className="text-xs text-destructive">{(error ?? write.error)!.message}</p>}
      {/* PAN-6052 (SPEC row 48): screenshots and recordings. */}
      <CapturesSection />
    </div>
  );
}
