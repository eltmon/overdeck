/**
 * Settings → Providers → Custom gateways (PAN-8204): the user's own
 * OpenAI-compatible endpoints. Each is saved on its own with its Save button,
 * apart from the autosave of the page, because a half-typed address is no gateway.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { settingsPlaceLabel } from '@overdeck/contracts';

import { useConfirm } from '../../DialogProvider';
import { invalidateAvailableModelsCache } from '../../shared/ModelPicker';
import { settingsPlaceProps } from '../settingsPlace';
import { GATEWAY_BUTTON, GatewayForm } from './GatewayForm';
import { fetchGateways, GATEWAYS_QUERY_KEY, saveGateway, type Gateway, type GatewayInput } from './gatewaysApi';

/** The open form: an existing gateway's name, or a new one. */
type Open = { name: string } | 'new' | null;

function statusOf(gateway: Gateway): { text: string; good: boolean } {
  const { modelCount, error } = gateway.status;
  if (!gateway.hasKey) return { text: 'No key', good: false };
  if (error) return { text: 'No models', good: false };
  return { text: modelCount === 1 ? '1 model' : `${modelCount} models`, good: modelCount > 0 };
}

export function GatewaysPanel() {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [open, setOpen] = useState<Open>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** The gateway whose form closes, '' for none: its Edit button, or Add gateway, gets the focus of the form. */
  const closing = useRef<string | null>(null);
  const [takenName, setTakenName] = useState<string | null>(null);
  const { data, error: loadError, isLoading } = useQuery({ queryKey: GATEWAYS_QUERY_KEY, queryFn: () => fetchGateways(), retry: false });

  const refreshPickers = () => {
    invalidateAvailableModelsCache();
    void queryClient.invalidateQueries({ queryKey: ['available-models'] });
    void queryClient.invalidateQueries({ queryKey: ['settings'] });
  };
  const save = useMutation({
    mutationFn: saveGateway,
    onSuccess: (answer, { name, gateway }) => {
      queryClient.setQueryData(GATEWAYS_QUERY_KEY, answer);
      closing.current = gateway === null ? '' : name;
      setOpen(null);
      refreshPickers();
    },
  });
  const check = useMutation({
    mutationFn: () => fetchGateways(true),
    onSuccess: (answer) => {
      queryClient.setQueryData(GATEWAYS_QUERY_KEY, answer);
      refreshPickers();
    },
  });

  // Without this the focus falls back to the page, which scrolls away from the panel on a phone.
  useEffect(() => {
    if (open !== null || closing.current === null) return;
    const button = panel.current?.querySelector<HTMLButtonElement>(closing.current === '' ? '[data-add-gateway]' : `[data-gateway="${closing.current}"] button`);
    if (!button) return; // The row of a new gateway comes with the next `data`.
    closing.current = null;
    button.focus();
  }, [open, data]);

  const show = (next: Open) => {
    if (next === null) closing.current = open === null || open === 'new' ? '' : open.name;
    save.reset();
    setTakenName(null);
    setOpen(next);
  };
  const remove = async (name: string) => {
    const agreed = await confirm({
      title: `Remove ${name}?`,
      message: 'Its address and its stored key are deleted. A role that uses one of its models does not start until you choose another model.',
      confirmLabel: 'Remove',
      variant: 'destructive',
    });
    if (agreed) save.mutate({ name, gateway: null });
  };
  const submit = (name: string, gateway: GatewayInput) => {
    // A save with a known name would replace that gateway.
    const isTaken = open === 'new' && data?.gateways.some((known) => known.name === name) === true;
    setTakenName(isTaken ? name : null);
    if (!isTaken) save.mutate({ name, gateway });
  };
  const formProps = {
    allowedHeaders: data?.allowedHeaders ?? [],
    saving: save.isPending,
    error: takenName ? `A gateway is already named ${takenName}. Edit that one, or choose another name.` : save.error?.message ?? null,
    onSave: submit,
    onCancel: () => show(null),
  };
  const failed = check.error ?? loadError;

  return (
    <div ref={panel} {...settingsPlaceProps('custom-gateways')} className="mt-6 scroll-mt-4">
      <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('custom-gateways')}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        An OpenAI-compatible endpoint of your own, such as LiteLLM or vLLM. Its models show in every model picker and run on Pi or oh-my-pi.
      </p>
      {isLoading && <p className="mt-3 text-xs text-muted-foreground">Loading gateways…</p>}
      {data?.gateways.length === 0 && open === null && <p className="mt-3 text-xs text-muted-foreground">No gateways yet.</p>}
      <ul className="mt-2 space-y-2">
        {data?.gateways.map((gateway) => {
          const editing = open !== null && open !== 'new' && open.name === gateway.name;
          const status = statusOf(gateway);
          return (
            <li key={gateway.name} data-gateway={gateway.name} className="rounded-lg border border-border">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">{gateway.name}</span>
                <span className="order-last w-full break-all font-mono text-[11px] text-muted-foreground sm:order-none sm:w-auto sm:min-w-0 sm:flex-1">{gateway.baseUrl}</span>
                <span className={`ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${status.good ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning'}`}>{status.text}</span>
                <button type="button" aria-expanded={editing} aria-label={`Edit ${gateway.name}`} onClick={() => show(editing ? null : { name: gateway.name })} className={GATEWAY_BUTTON}>Edit</button>
              </div>
              {gateway.status.error && <p className="px-3 pb-2 text-xs text-warning">{gateway.status.error}</p>}
              {gateway.status.rejected > 0 && (
                <p className="px-3 pb-2 text-xs text-muted-foreground">{gateway.status.rejected} of its model ids cannot be used and are left out.</p>
              )}
              {editing && <GatewayForm gateway={gateway} {...formProps} onRemove={() => void remove(gateway.name)} />}
            </li>
          );
        })}
        {data?.problems.map((problem) => (
          <li key={problem.name} role="alert" className="rounded-lg border border-border px-3 py-2 text-xs text-warning">
            The entry {problem.name} in config.yaml did not load: {problem.reason}.
          </li>
        ))}
        {open === 'new' && <li className="rounded-lg border border-border pt-2"><GatewayForm {...formProps} /></li>}
      </ul>
      {failed && <p role="alert" className="mt-2 text-xs text-destructive">The gateways could not be read: {failed.message}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {open !== 'new' && data && <button type="button" data-add-gateway="" onClick={() => show('new')} className={GATEWAY_BUTTON}>Add gateway</button>}
        {(failed || (data && data.gateways.length > 0)) && (
          <button type="button" disabled={check.isPending} onClick={() => check.mutate()} className={GATEWAY_BUTTON}>{check.isPending ? 'Checking…' : 'Check again'}</button>
        )}
      </div>
    </div>
  );
}
