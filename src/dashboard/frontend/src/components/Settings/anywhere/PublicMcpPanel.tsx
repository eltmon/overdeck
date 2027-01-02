/**
 * Settings → Anywhere → Public MCP for hosted bots (PAN-4947 FR-7). The buttons of `FunnelControl` open and close
 * `/mcp` and the OAuth sign-in pages on the internet (PAN-8471); below them stand the requests of each client.
 */
import { useQuery } from '@tanstack/react-query';
import { settingsPlaceLabel } from '@overdeck/contracts';

import { settingsPlaceProps } from '../settingsPlace';
import { ANYWHERE_PUBLIC_MCP_QUERY_KEY, loadPublicMcp, type PublicMcpUsage, type PublicMcpUsageCounts } from './anywhereApi';
import { FunnelControl } from './FunnelControl';

/** `12` when nothing was refused, else `12 · 3 refused` (PAN-6731). */
function countsText(counts: PublicMcpUsageCounts): string {
  return counts.refused > 0 ? `${counts.ok} · ${counts.refused} refused` : `${counts.ok}`;
}

/** Settings → Anywhere → Public MCP → "Requests by client" (PAN-6731 FR-8), shown while the address is closed too. */
function PublicMcpUsageList({ usage }: { usage: PublicMcpUsage }) {
  return (
    <div data-component="public-mcp-usage" className="pt-2">
      <p className="text-xs text-muted-foreground">Requests by client</p>
      {usage.clients.length === 0 ? (
        <p className="text-xs text-muted-foreground">No public MCP requests in the last 7 days.</p>
      ) : (
        <table className="w-full text-xs">
          <thead>
            <tr>
              <th className="text-left text-muted-foreground font-normal">Client</th>
              <th className="text-left text-muted-foreground font-normal">Last hour</th>
              <th className="text-left text-muted-foreground font-normal">Last 24 hours</th>
              <th className="text-left text-muted-foreground font-normal">Last 7 days</th>
            </tr>
          </thead>
          <tbody>
            {usage.clients.map((row) => (
              <tr key={row.clientId ?? 'none'} data-client-id={row.clientId ?? 'none'}>
                <td className="text-foreground">{row.clientName ?? row.clientId ?? 'No client (sign-in pages, file links)'}</td>
                <td data-label="Last hour" className="text-foreground">{countsText(row.lastHour)}</td>
                <td data-label="Last 24 hours" className="text-foreground">{countsText(row.lastDay)}</td>
                <td data-label="Last 7 days" className="text-foreground">{countsText(row.lastWeek)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function PublicMcpPanel() {
  const { data, error } = useQuery({ queryKey: ANYWHERE_PUBLIC_MCP_QUERY_KEY, queryFn: loadPublicMcp });

  return (
    <div {...settingsPlaceProps('anywhere-public-mcp')} data-component="public-mcp-panel" className="scroll-mt-4">
      <h3 className="text-sm font-medium text-foreground mb-2">{settingsPlaceLabel('anywhere-public-mcp')}</h3>
      <div className="space-y-2 px-4">
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          A hosted bot needs a public address. Only sign-ins you approve in this dashboard get access. Close it when no
          hosted bot needs it.
        </p>
        <FunnelControl surface="bots" />
        {error && <p className="text-xs text-destructive">Could not load public MCP: {error.message}</p>}
        {data?.usage ? <PublicMcpUsageList usage={data.usage} /> : null}
      </div>
    </div>
  );
}
