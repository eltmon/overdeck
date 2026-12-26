/**
 * MobileTokenRate — the token rate above the phone's conversation list (PAN-7208).
 *
 * The phone app bundles its screens and can be newer than the server it talks
 * to. A server that does not know `pan.subscribeTokenRate` answers with a defect
 * that ends every stream on the socket, so this subscribes only after
 * `/api/environment` has reported the capability `tokenRate`.
 */
import { useQuery } from '@tanstack/react-query';
import { parseLinkedConversationName, type EnvironmentDescriptor } from '@overdeck/contracts';

import { TokenRateGraph } from '../../App/topbar/TokenRateGraph';
import { useUIPreferences } from '../../hooks/useUIPreferences';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { formatTokenRate, rowReporting, tokenRateView, useTokenRate, type TokenRateView } from '../../lib/tokenRate';
import type { Conversation } from '../CommandDeck/ConversationList';

async function fetchCapabilities(): Promise<EnvironmentDescriptor['capabilities']> {
  const res = await fetchWithTimeout('/api/environment');
  if (!res.ok) throw new Error(`Failed to read the environment: ${res.status}`);
  return ((await res.json()) as EnvironmentDescriptor).capabilities;
}

function rateText(view: TokenRateView): string {
  if (view.kind === 'missing') return 'Token use unknown';
  return `${formatTokenRate(view.kind === 'active' ? view.perMinute : 0)} tokens per minute`;
}

export function MobileTokenRate({ rows }: { rows: readonly Conversation[] }) {
  const { prefs } = useUIPreferences();
  const { data: capabilities } = useQuery({
    queryKey: ['environment-capabilities'],
    queryFn: fetchCapabilities,
    staleTime: Infinity,
  });
  const enabled = prefs.tokenRate && capabilities?.tokenRate === true;
  const state = useTokenRate(enabled);
  if (!enabled) return null;

  const view = tokenRateView(state, rows
    .filter((row) => row.isWorking === true)
    .map((row) => rowReporting({ harness: row.harness ?? undefined, linked: parseLinkedConversationName(row.name) !== null })));
  return (
    <div data-testid="mobile-token-rate" className="flex items-center gap-3 border-b border-border px-4 py-2.5 text-xs tabular-nums text-muted-foreground">
      <TokenRateGraph view={view} width={96} height={24} />
      <span>{rateText(view)}</span>
    </div>
  );
}
