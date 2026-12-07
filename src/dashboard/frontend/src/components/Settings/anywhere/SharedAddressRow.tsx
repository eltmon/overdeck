/**
 * The "Reachable through mcp.overdeck.ai" switch (PAN-6240 WI-8, WI-9): one place for its
 * wording, used by Settings → Anywhere and the Bots page. The shared address ends TLS at
 * overdeck.ai, so the text says overdeck.ai can read its traffic; the machine's own address
 * stays end-to-end encrypted. The row shows only while the relay switch is on and the relay
 * offers the shared address, or the saved switch is already on so it can be turned off (D-23).
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Toggle } from '../Shared/Toggle';
import { ANYWHERE_MCP_RELAY_QUERY_KEY, apiError, isOk, saveMcpRelay, type McpRelayStatus } from './anywhereApi';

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

export function CopyLine({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-start gap-2">
      <code className={CODE_CLASS}>{value}</code>
      <button type="button" onClick={() => void copyText(value)} aria-label={label} className={COPY_CLASS}>
        Copy
      </button>
    </div>
  );
}

/** D-23: the relay is on, and the relay offers the shared address or the saved switch is on. */
export function showsSharedAddressRow(data: McpRelayStatus): boolean {
  return data.enabled && (data.sharedAvailable || data.shared);
}

/** Saves the shared switch, shows a refused PUT's message, and refreshes the relay status. */
export function SharedAddressRow({ data, onChanged }: { data: McpRelayStatus; onChanged?: () => void | Promise<void> }) {
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  if (!showsSharedAddressRow(data)) return null;

  const change = async (next: boolean) => {
    setSaving(true);
    setRefusal(null);
    try {
      const result = await saveMcpRelay({ shared: next });
      if (!isOk(result)) {
        const body = result.body as { message?: unknown } | null;
        setRefusal(typeof body?.message === 'string' ? body.message : apiError(result));
      }
    } catch (err) {
      setRefusal((err as Error).message);
    }
    setSaving(false);
    await Promise.all([queryClient.invalidateQueries({ queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY }), onChanged?.()]);
  };

  return (
    <div data-component="shared-address-row" className="space-y-2 pt-2">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[13px] text-foreground">Reachable through mcp.overdeck.ai</p>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            Lets assistants that need one fixed address, such as ChatGPT, connect to this machine through
            https://mcp.overdeck.ai/mcp. overdeck.ai can read the MCP traffic that comes through that shared address.
            This machine&apos;s own address stays encrypted end to end, and overdeck.ai cannot read it. You approve
            every sign-in here, unless a standing approval level is set for a review machine.
          </p>
        </div>
        <Toggle
          checked={data.shared}
          onChange={(next) => void change(next)}
          disabled={saving}
          ariaLabel="Reachable through mcp.overdeck.ai"
        />
      </div>
      {data.shared && (
        <>
          <p className="text-xs text-muted-foreground pt-1">Shared URL:</p>
          <CopyLine value={data.sharedUrl} label="Copy shared MCP URL" />
        </>
      )}
      {data.sharedAutoApprove !== null && (
        <p role="status" className="text-xs text-warning">
          Sign-ins through mcp.overdeck.ai are approved automatically at level {data.sharedAutoApprove}
          {' '}(mcp.public.relay.shared_auto_approve). Use this only on a review machine with sample data.
        </p>
      )}
      {refusal && <p role="alert" className="text-xs text-destructive">{refusal}</p>}
    </div>
  );
}
