/**
 * Settings → Anywhere → Public MCP through overdeck.ai (PAN-5494 FR-5, D-9). The switch
 * claims a relay hostname from the account service and starts the machine's tunnel to the
 * overdeck.ai relay. The relay forwards the still-encrypted connection; TLS ends here.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Toggle } from '../Shared/Toggle';
import {
  ANYWHERE_MCP_RELAY_QUERY_KEY,
  ANYWHERE_PUBLIC_MCP_QUERY_KEY,
  apiError,
  isOk,
  loadMcpRelay,
  saveMcpRelay,
  type McpRelayStatus,
} from './anywhereApi';

const CODE_CLASS = 'flex-1 min-w-0 block select-all overflow-x-auto whitespace-pre rounded-md border border-border bg-muted/30 px-2 py-1.5 font-mono text-xs text-foreground';
const COPY_CLASS = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors';

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Copied');
  } catch (err) {
    toast.error(`Could not copy: ${(err as Error).message}`);
  }
}

function CopyLine({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-start gap-2">
      <code className={CODE_CLASS}>{value}</code>
      <button type="button" onClick={() => void copyText(value)} aria-label={label} className={COPY_CLASS}>
        Copy
      </button>
    </div>
  );
}

function StateLine({ data }: { data: McpRelayStatus }) {
  if (!data.enabled) return <p className="text-xs text-muted-foreground">Off. The relay sends nothing to this machine.</p>;
  switch (data.state) {
    case 'online':
      return <p className="text-xs text-muted-foreground">Online.</p>;
    case 'certificate':
      return (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p>Connected. Getting a certificate for {data.hostname}…</p>
          {data.error && <p>Last attempt failed: {data.error}</p>}
          {data.certificateRetryAt && <p>Next attempt: {new Date(data.certificateRetryAt).toLocaleString()}</p>}
        </div>
      );
    case 'error':
      return <p className="text-xs text-destructive">{data.error ?? 'Something went wrong.'}</p>;
    default:
      return <p className="text-xs text-muted-foreground">Connecting to the overdeck.ai relay…</p>;
  }
}

const polling = (data: McpRelayStatus | undefined): number | false =>
  data?.enabled && (data.state === 'connecting' || data.state === 'certificate') ? 3000 : false;

export function PublicMcpRelayPanel() {
  const queryClient = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY,
    queryFn: loadMcpRelay,
    refetchInterval: (query) => polling(query.state.data),
  });
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const change = async (next: boolean) => {
    setSaving(true);
    setRefusal(null);
    try {
      const result = await saveMcpRelay(next);
      if (!isOk(result)) {
        const body = result.body as { message?: unknown } | null;
        const text = typeof body?.message === 'string' ? body.message : apiError(result);
        setRefusal(text);
      }
    } catch (err) {
      setRefusal((err as Error).message);
    }
    setSaving(false);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ANYWHERE_PUBLIC_MCP_QUERY_KEY }),
    ]);
  };

  return (
    <div data-component="public-mcp-relay-panel">
      <h3 className="text-sm font-medium text-foreground mb-2">Public MCP through overdeck.ai</h3>
      {isLoading ? (
        <p className="text-xs text-muted-foreground px-4 py-3">Loading the relay…</p>
      ) : error || !data ? (
        <p className="text-xs text-destructive px-4 py-3">Could not load the relay: {(error as Error | null)?.message ?? 'no data'}</p>
      ) : (
        <div className="space-y-2 px-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-[13px] text-foreground">Public MCP through overdeck.ai</p>
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                Gives hosted bots a fixed https address on overdeck.ai, with no Tailscale. overdeck.ai forwards the
                encrypted connection and cannot read MCP traffic: TLS ends on this machine. Needs an overdeck.ai account
                with the relay add-on. Only sign-ins you approve in this dashboard get access.
              </p>
            </div>
            <Toggle checked={data.enabled} onChange={(next) => void change(next)} disabled={saving} />
          </div>
          <StateLine data={data} />
          {data.enabled && data.url && (
            <>
              <p className="text-xs text-muted-foreground pt-1">Public URL:</p>
              <CopyLine value={data.url} label="Copy relay MCP URL" />
            </>
          )}
          {data.certificateExpiresAt && (
            <p className="text-xs text-muted-foreground">
              Certificate expires {new Date(data.certificateExpiresAt).toLocaleDateString()}.
            </p>
          )}
          {refusal && <p role="alert" className="text-xs text-destructive">{refusal}</p>}
          {data.ctAlert === true && (
            <p role="alert" className="text-xs text-destructive">
              A certificate for this hostname that this machine did not request appeared in a public Certificate
              Transparency log. Turn the relay off and report it.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
