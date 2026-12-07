/**
 * PAN-6218 WI-4 (D-4): which Bots page row a request or a connection belongs to. Pure functions
 * over server data, so a reload attributes everything the same way. Every connector, MCP sign-in,
 * connector access request and MCP sign-in approval lands in exactly one row; anything no
 * specific row matches lands in `other-mcp` (FR-13).
 */
import { knownMcpClient } from '@overdeck/contracts';

import type { McpSignIn, McpSignInApproval } from '../Settings/anywhere/anywhereApi';
import type { ConnectorAccessRequestRow, ConnectorRow } from '../Settings/anywhere/botsApi';
import { BOT_PLATFORMS, type BotPlatform } from '../Settings/anywhere/botSnippets';
import { BOT_ROW_KIND } from './botModel';

export type BotConnection = { kind: 'connector'; row: ConnectorRow } | { kind: 'sign-in'; row: McpSignIn };
export type BotPending = { kind: 'connector-request'; row: ConnectorAccessRequestRow } | { kind: 'mcp-approval'; row: McpSignInApproval };

export interface BotRowGroup {
  connections: BotConnection[];
  /** Oldest first. */
  pending: BotPending[];
}

/** D-4 rule 1: by the request's platform; `other` goes to `other-mcp`. */
export function rowForAccessRequest(request: Pick<ConnectorAccessRequestRow, 'platform'>): BotPlatform {
  switch (request.platform) {
    case 'hermes':
    case 'openclaw':
    case 'grok-build':
    case 'grok-bot':
      return request.platform;
    default:
      return 'other-mcp';
  }
}

/** D-4 rule 2: connector records carry no platform, so the name's prefix decides, longest label first. */
const CONNECTOR_NAME_PREFIXES: ReadonlyArray<[prefix: string, row: BotPlatform]> = [
  ['grok build', 'grok-build'],
  ['grok bot', 'grok-bot'],
  ['openclaw', 'openclaw'],
  ['hermes', 'hermes'],
];

export function rowForConnector(connector: Pick<ConnectorRow, 'name'>): BotPlatform {
  const name = connector.name.trim().toLowerCase();
  return CONNECTOR_NAME_PREFIXES.find(([prefix]) => name.startsWith(prefix))?.[1] ?? 'other-mcp';
}

/**
 * The hosted row an app's client name names, or null. A known client (PAN-6236 FR-6) goes to the
 * row of the product it stands for: Grok Bot registers as "Cursor".
 */
function rowForClientName(clientName: string): BotPlatform | null {
  const known = knownMcpClient(clientName);
  if (known) {
    const row = BOT_PLATFORMS.find((entry) => entry.label === known.product)?.id;
    if (row) return row;
  }
  if (/grok|xai|x\.ai/i.test(clientName)) return 'grok-bot';
  if (/chatgpt|openai/i.test(clientName)) return 'chatgpt';
  if (/claude|anthropic/i.test(clientName)) return 'claude';
  return null;
}

/** D-4 rule 3: a headless sign-in is `pan mcp oauth issue` (the xAI API row); else the client name. */
export function rowForSignIn(signIn: Pick<McpSignIn, 'headless' | 'clientName'>): BotPlatform {
  if (signIn.headless) return 'xai-api';
  return rowForClientName(signIn.clientName) ?? 'other-mcp';
}

/**
 * D-4 rule 4: by the client name; else, when exactly one hosted row is waiting with its address
 * copied, that row; else `other-mcp`.
 */
export function rowForApproval(approval: Pick<McpSignInApproval, 'clientName'>, addressPhaseHostedRows: readonly BotPlatform[]): BotPlatform {
  const named = rowForClientName(approval.clientName);
  if (named) return named;
  const waiting = [...new Set(addressPhaseHostedRows)].filter((row) => BOT_ROW_KIND[row] === 'hosted');
  return waiting.length === 1 ? waiting[0] : 'other-mcp';
}

/** Every row, in BOT_PLATFORMS order, with its connections and its pending requests (oldest first). */
export function groupByRow(input: {
  connectors: readonly ConnectorRow[];
  signIns: readonly McpSignIn[];
  accessRequests: readonly ConnectorAccessRequestRow[];
  approvals: readonly McpSignInApproval[];
  addressPhaseHostedRows: readonly BotPlatform[];
}): Record<BotPlatform, BotRowGroup> {
  const groups = Object.fromEntries(BOT_PLATFORMS.map(({ id }) => [id, { connections: [], pending: [] }])) as unknown as Record<
    BotPlatform,
    BotRowGroup
  >;
  for (const row of input.connectors) groups[rowForConnector(row)].connections.push({ kind: 'connector', row });
  for (const row of input.signIns) groups[rowForSignIn(row)].connections.push({ kind: 'sign-in', row });
  for (const row of input.accessRequests) groups[rowForAccessRequest(row)].pending.push({ kind: 'connector-request', row });
  for (const row of input.approvals) {
    groups[rowForApproval(row, input.addressPhaseHostedRows)].pending.push({ kind: 'mcp-approval', row });
  }
  for (const group of Object.values(groups)) {
    group.pending.sort((a, b) => Date.parse(a.row.createdAt) - Date.parse(b.row.createdAt));
  }
  return groups;
}
