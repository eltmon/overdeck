import { describe, expect, it } from 'vitest';

import type { McpSignIn, McpSignInApproval } from '../../Settings/anywhere/anywhereApi';
import type { ConnectorAccessRequestRow, ConnectorRow } from '../../Settings/anywhere/botsApi';
import { BOT_PLATFORMS } from '../../Settings/anywhere/botSnippets';
import { groupByRow, rowForAccessRequest, rowForApproval, rowForConnector, rowForSignIn } from '../botAttribution';

function connector(name: string, id = name): ConnectorRow {
  return { id, name, scopes: ['read:state'], createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null };
}

function signIn(clientName: string, headless = false): McpSignIn {
  return {
    familyId: `fam-${clientName}`,
    clientId: `client-${clientName}`,
    clientName,
    level: 'read',
    scopes: ['read:state', 'read:conversations'],
    createdAt: '2026-12-01T00:00:00Z',
    lastUsedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: '2027-01-01T00:00:00Z',
    headless,
  };
}

function accessRequest(platform: ConnectorAccessRequestRow['platform'], createdAt = '2026-12-01T00:00:00Z', id = `${platform}-${createdAt}`): ConnectorAccessRequestRow {
  return { id, name: `${platform} bot`, platform, scopes: ['read:state'], code: '123 456', createdAt, expiresAt: '2026-12-01T00:30:00Z' };
}

function approval(clientName: string, createdAt = '2026-12-01T00:00:00Z'): McpSignInApproval {
  return {
    id: `approval-${clientName}-${createdAt}`,
    clientId: `client-${clientName}`,
    clientName,
    redirectHost: 'example.com',
    requestedLevel: 'read',
    ingress: null,
    clientIp: '127.0.0.1',
    createdAt,
    expiresAt: '2026-12-01T00:30:00Z',
  };
}

describe('rowForAccessRequest (D-4 rule 1)', () => {
  it('uses the platform, and other goes to other-mcp', () => {
    expect(rowForAccessRequest({ platform: 'hermes' })).toBe('hermes');
    expect(rowForAccessRequest({ platform: 'openclaw' })).toBe('openclaw');
    expect(rowForAccessRequest({ platform: 'grok-build' })).toBe('grok-build');
    expect(rowForAccessRequest({ platform: 'grok-bot' })).toBe('grok-bot');
    expect(rowForAccessRequest({ platform: 'other' })).toBe('other-mcp');
  });
});

describe('rowForConnector (D-4 rule 2)', () => {
  it('matches the name prefix case-insensitively, longest label first', () => {
    expect(rowForConnector({ name: 'Grok Build bot' })).toBe('grok-build');
    expect(rowForConnector({ name: 'Grok Bot' })).toBe('grok-bot');
    expect(rowForConnector({ name: 'grok bot at work' })).toBe('grok-bot');
    expect(rowForConnector({ name: 'Hermes bot' })).toBe('hermes');
    expect(rowForConnector({ name: 'OPENCLAW' })).toBe('openclaw');
  });

  it('puts every other name in other-mcp', () => {
    expect(rowForConnector({ name: 'my thing' })).toBe('other-mcp');
    expect(rowForConnector({ name: 'My Hermes' })).toBe('other-mcp');
    expect(rowForConnector({ name: 'Grok' })).toBe('other-mcp');
  });
});

describe('rowForSignIn (D-4 rule 3)', () => {
  it('puts a headless sign-in in xai-api, whatever its name', () => {
    expect(rowForSignIn({ headless: true, clientName: 'ChatGPT' })).toBe('xai-api');
  });

  it('matches the client name keywords', () => {
    expect(rowForSignIn({ headless: false, clientName: 'ChatGPT' })).toBe('chatgpt');
    expect(rowForSignIn({ headless: false, clientName: 'OpenAI connector' })).toBe('chatgpt');
    expect(rowForSignIn({ headless: false, clientName: 'Grok' })).toBe('grok-bot');
    expect(rowForSignIn({ headless: false, clientName: 'x.ai MCP' })).toBe('grok-bot');
    expect(rowForSignIn({ headless: false, clientName: 'Claude' })).toBe('claude');
    expect(rowForSignIn({ headless: false, clientName: 'Anthropic' })).toBe('claude');
    expect(rowForSignIn({ headless: false, clientName: 'MCP Client' })).toBe('other-mcp');
  });
});

describe('rowForApproval (D-4 rule 4)', () => {
  it('matches the client name keywords first', () => {
    expect(rowForApproval({ clientName: 'Claude' }, ['chatgpt'])).toBe('claude');
  });

  it('gives an unnamed app to the single hosted row in the address phase', () => {
    expect(rowForApproval({ clientName: 'MCP Client' }, ['chatgpt'])).toBe('chatgpt');
    expect(rowForApproval({ clientName: 'MCP Client' }, ['grok-bot', 'grok-bot'])).toBe('grok-bot');
  });

  it('puts a known client in the row of the product it stands for (PAN-6236 FR-6)', () => {
    expect(rowForApproval({ clientName: 'Cursor' }, [])).toBe('grok-bot');
    expect(rowForSignIn({ headless: false, clientName: 'Cursor' })).toBe('grok-bot');
    expect(rowForApproval({ clientName: 'Some App' }, [])).toBe('other-mcp');
  });

  it('gives it to other-mcp when no hosted row or more than one is in the address phase', () => {
    expect(rowForApproval({ clientName: 'MCP Client' }, [])).toBe('other-mcp');
    expect(rowForApproval({ clientName: 'MCP Client' }, ['chatgpt', 'claude'])).toBe('other-mcp');
    // A non-hosted row in the list does not count.
    expect(rowForApproval({ clientName: 'MCP Client' }, ['xai-api'])).toBe('other-mcp');
  });
});

describe('groupByRow', () => {
  it('has every row, in BOT_PLATFORMS order, empty without input', () => {
    const groups = groupByRow({ connectors: [], signIns: [], accessRequests: [], approvals: [], addressPhaseHostedRows: [] });
    expect(Object.keys(groups)).toEqual(BOT_PLATFORMS.map(({ id }) => id));
    for (const group of Object.values(groups)) expect(group).toEqual({ connections: [], pending: [] });
  });

  it('places every input in exactly one row (FR-13), two connections on one platform both in that row', () => {
    const input = {
      connectors: [connector('Hermes bot', 'c1'), connector('Hermes bot', 'c2'), connector('Grok Build bot'), connector('mystery')],
      signIns: [signIn('ChatGPT'), signIn('Claude'), signIn('script', true), signIn('Some App')],
      accessRequests: [accessRequest('openclaw'), accessRequest('other')],
      approvals: [approval('Grok'), approval('MCP Client')],
      addressPhaseHostedRows: ['chatgpt' as const],
    };
    const groups = groupByRow(input);

    const total = Object.values(groups).reduce((sum, group) => sum + group.connections.length + group.pending.length, 0);
    expect(total).toBe(input.connectors.length + input.signIns.length + input.accessRequests.length + input.approvals.length);

    expect(groups.hermes.connections.map((entry) => entry.kind === 'connector' && entry.row.id)).toEqual(['c1', 'c2']);
    expect(groups['grok-build'].connections).toHaveLength(1);
    expect(groups.chatgpt.connections).toHaveLength(1);
    expect(groups.chatgpt.pending.map((entry) => entry.kind)).toEqual(['mcp-approval']);
    expect(groups.claude.connections).toHaveLength(1);
    expect(groups['xai-api'].connections).toHaveLength(1);
    expect(groups.openclaw.pending.map((entry) => entry.kind)).toEqual(['connector-request']);
    expect(groups['grok-bot'].pending.map((entry) => entry.kind)).toEqual(['mcp-approval']);
    expect(groups['other-mcp'].connections.map((entry) => entry.kind)).toEqual(['connector', 'sign-in']);
    expect(groups['other-mcp'].pending.map((entry) => entry.kind)).toEqual(['connector-request']);
  });

  it('sorts each row’s pending requests oldest first across both kinds', () => {
    const groups = groupByRow({
      connectors: [],
      signIns: [],
      accessRequests: [accessRequest('other', '2026-12-01T00:05:00Z'), accessRequest('other', '2026-12-01T00:01:00Z')],
      approvals: [approval('Some App', '2026-12-01T00:03:00Z')],
      addressPhaseHostedRows: [],
    });
    expect(groups['other-mcp'].pending.map((entry) => entry.row.createdAt)).toEqual([
      '2026-12-01T00:01:00Z',
      '2026-12-01T00:03:00Z',
      '2026-12-01T00:05:00Z',
    ]);
  });
});
