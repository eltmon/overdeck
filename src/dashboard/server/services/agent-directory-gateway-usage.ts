/**
 * Tokens and cost of the directory entries whose model is behind a custom
 * gateway (PAN-8204). Their transcripts hold a cost of 0 that means nothing, so
 * the amount and what it rests on come from the cost ledger.
 */
import type { DirectoryEntry, DirectoryGatewayUsage } from '@overdeck/contracts';

import { isGatewayModel } from '../../../lib/fleet/gateway-model-id.js';
import { NO_GATEWAY_USAGE, readGatewayUsage } from '../../../lib/overdeck/gateway-usage.js';

export type ReadGatewayUsage = (agentIds: readonly string[]) => ReadonlyMap<string, DirectoryGatewayUsage>;

/** The ledger knows a conversation by its terminal session. */
function ledgerId(entry: DirectoryEntry): string {
  return entry.runtimeId ?? entry.id;
}

export function withGatewayUsage(entries: readonly DirectoryEntry[], read: ReadGatewayUsage = readGatewayUsage): DirectoryEntry[] {
  const onGateway = entries.filter((entry) => entry.kind !== 'subagent' && isGatewayModel(entry.model));
  if (onGateway.length === 0) return [...entries];
  let usage: ReadonlyMap<string, DirectoryGatewayUsage>;
  try {
    usage = read(onGateway.map(ledgerId));
  } catch (error) {
    console.warn('[agent-directory] gateway usage could not be read:', error instanceof Error ? error.message : String(error));
    usage = new Map();
  }
  const chosen = new Set(onGateway);
  return entries.map((entry) => {
    if (!chosen.has(entry)) return entry;
    const gatewayUsage = usage.get(ledgerId(entry)) ?? NO_GATEWAY_USAGE;
    return { ...entry, costUsd: gatewayUsage.costUsd, gatewayUsage };
  });
}
