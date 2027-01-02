/**
 * The open and close buttons of the public address on port 8443 (PAN-8471), for hosted bots and for triggers. Both
 * share the address, so both read one status. Only a browser on this machine gets buttons; the server refuses the rest.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useConfirm } from '../../DialogProvider';
import { openAnywhereDialog } from './anywhereDialogStore';
import {
  ANYWHERE_MCP_RELAY_QUERY_KEY,
  ANYWHERE_PUBLIC_MCP_QUERY_KEY,
  ANYWHERE_STATUS_QUERY_KEY,
  ANYWHERE_TRIGGERS_QUERY_KEY,
  apiError,
  isOk,
  loadAnywhereStatus,
  loadMcpRelay,
  loadPublicMcp,
} from './anywhereApi';
import { CopyLine } from './SharedAddressRow';
import { loadFunnelStatus, postFunnel, TAILSCALE_FUNNEL_QUERY_KEY, type FunnelFailure, type FunnelSurface } from './tailscaleApi';

const BUTTON = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50';

const SURFACES: Record<FunnelSurface, { path: string; copyLabel: string; title: string; text: (address: string) => string }> = {
  bots: {
    path: '/mcp',
    copyLabel: 'Copy public MCP URL',
    title: 'Open the address for bots?',
    text: (address) => `Anyone on the internet can then reach the sign-in page of this Overdeck at ${address}. `
      + 'Only sign-ins you approve in this dashboard get access.',
  },
  triggers: {
    path: '/hooks',
    copyLabel: 'Copy trigger address',
    title: 'Open the address for triggers?',
    text: (address) => `Anyone on the internet can then send events to ${address}. `
      + 'Only a request with the secret URL of one of your triggers does something.',
  },
};

const NEEDS_TAILSCALE: readonly string[] = ['not-running', 'https-disabled', 'access-denied'] satisfies FunnelFailure['reason'][];

async function changeFunnel(surface: FunnelSurface, open: boolean): Promise<FunnelFailure | null> {
  const result = await postFunnel(surface, open);
  if (isOk(result)) return null;
  const body = result.body as Partial<FunnelFailure> | null;
  return body?.reason && body.message ? (body as FunnelFailure) : { ok: false, reason: 'failed', message: apiError(result) };
}

function Failure({ failure }: { failure: FunnelFailure }) {
  return (
    <div className="space-y-1">
      <p role="alert" className="text-xs text-destructive">{failure.message}</p>
      <div className="flex flex-wrap items-center gap-3">
        {NEEDS_TAILSCALE.includes(failure.reason) && (
          <button type="button" className={BUTTON} onClick={() => openAnywhereDialog('tailscale-setup')}>Set up Tailscale</button>
        )}
        {failure.adminUrl && (
          <a href={failure.adminUrl} target="_blank" rel="noreferrer" className="text-xs text-primary hover:underline">
            Open Tailscale&apos;s settings
          </a>
        )}
      </div>
    </div>
  );
}

export function FunnelControl({ surface }: { surface: FunnelSurface }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const forBots = surface === 'bots';
  const { data: funnel, error } = useQuery({ queryKey: TAILSCALE_FUNNEL_QUERY_KEY, queryFn: loadFunnelStatus });
  const { data: status, isError: statusFailed } = useQuery({ queryKey: ANYWHERE_STATUS_QUERY_KEY, queryFn: loadAnywhereStatus });
  const { data: publicMcp } = useQuery({ queryKey: ANYWHERE_PUBLIC_MCP_QUERY_KEY, queryFn: loadPublicMcp, enabled: forBots });
  const { data: relay } = useQuery({ queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY, queryFn: loadMcpRelay, enabled: forBots });
  const change = useMutation({
    mutationFn: (open: boolean) => changeFunnel(surface, open),
    // After a failure too: a part may have changed.
    onSettled: () => Promise.all([
      TAILSCALE_FUNNEL_QUERY_KEY, ANYWHERE_PUBLIC_MCP_QUERY_KEY, ANYWHERE_MCP_RELAY_QUERY_KEY, ANYWHERE_TRIGGERS_QUERY_KEY, ANYWHERE_STATUS_QUERY_KEY,
    ].map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
  });

  if (error) return <p className="text-xs text-destructive">Could not read the public address: {error.message}</p>;
  if (!funnel) return <p className="text-xs text-muted-foreground">Checking the public address…</p>;

  const { path, copyLabel, title, text } = SURFACES[surface];
  const base = funnel.host ? `https://${funnel.host}:8443` : null;
  const state = funnel.surfaces[surface];
  const throughRelay = forBots && relay?.enabled === true;
  // The switch alone opens nothing, but the paths could come back from a terminal.
  const onlySwitch = forBots && state === 'closed' && publicMcp?.enabled === true && relay?.enabled === false;
  const isRoot = status?.viewer?.kind === 'root-session';

  const open = async () => {
    const address = base ? `${base}${forBots ? '' : path}` : 'a public address of this computer';
    const message = `${text(address)} The rest of the dashboard stays private. A new browser then has to sign in to this dashboard.`;
    if (await confirm({ title, message, confirmLabel: 'Open to the internet', focusCancel: true })) change.mutate(true);
  };

  return (
    <div data-component={`funnel-control-${surface}`} className="space-y-2">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 text-[13px] text-foreground">
          {state === 'open' && <p>Reachable from the internet</p>}
          {state === 'partly' && <p>Not all paths are published.</p>}
          {state === 'closed' && <p>{onlySwitch ? 'Public MCP is on, but no path is published.' : 'Not reachable from the internet through Tailscale'}</p>}
          {state === 'closed' && throughRelay && <p>Open through overdeck.ai. Turn that off below.</p>}
        </div>
        {isRoot && (
          <div className="flex shrink-0 gap-2">
            {state !== 'open' && (
              <button type="button" className={BUTTON} disabled={change.isPending} onClick={() => void open()}>
                {change.isPending && change.variables ? 'Opening…' : 'Open to the internet'}
              </button>
            )}
            {(state !== 'closed' || onlySwitch) && (
              <button type="button" className={BUTTON} disabled={change.isPending} onClick={() => change.mutate(false)}>
                {change.isPending && !change.variables ? 'Closing…' : 'Close'}
              </button>
            )}
          </div>
        )}
      </div>
      {state === 'open' && base && <CopyLine value={`${base}${path}`} label={copyLabel} />}
      {state === 'open' && change.isSuccess && change.data === null && change.variables && (
        <p className="text-xs text-muted-foreground">A new address can take some minutes to answer.</p>
      )}
      {!change.isPending && change.data && <Failure failure={change.data} />}
      {change.error && <p role="alert" className="text-xs text-destructive">{change.error.message}</p>}
      {!isRoot && (status || statusFailed) && (
        <p className="text-xs text-muted-foreground">Open or close it in a browser on this machine.</p>
      )}
    </div>
  );
}
