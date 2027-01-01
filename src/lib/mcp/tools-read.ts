/**
 * The read tools of the Overdeck MCP server (PAN-4649 FR-5, FR-6):
 * `list_machines`, `list_conversations`, `search_conversations`,
 * `read_conversation` and `get_plan_usage` (PAN-6054). Each proxies one dashboard route; the route enforces
 * the scope. PAN-4651 D-4651-18: they reach linked machines through this
 * one — `list_machines` reads `GET /api/fleet/machines`, conversation rows
 * carry their machine, search merges `GET /api/fleet/search`, and a linked
 * conversation is named `@<label|env>/<name>` (the proxy forwards it).
 */
import type { DashboardApi } from './dashboard-api.js';
import {
  errorResult,
  isOk,
  jsonResult,
  optionalInteger,
  optionalString,
  requiredString,
  routeErrorResult,
  routeResult,
  type OverdeckTool,
} from './tool.js';
import { describeEmptyConversationSearch, isConversationIndexState, missingHarnessText } from '../conversation-search/index-state.js';

/** The conversation-row keys `list_conversations` returns. */
const CONVERSATION_KEYS = [
  'name',
  'title',
  'projectKey',
  'projectName',
  'harness',
  'model',
  'status',
  'issueId',
  'origin',
  'sessionAlive',
  'isWorking',
  'lastActivityAt',
  'pendingInputCount',
  'pendingInputKinds',
  'approvalWaitingSince',
  'parentConversationName',
  'firstMessageUnsent',
  'environmentId',
  'machineLabel',
  'machineState',
] as const;

function projectConversation(row: unknown): Record<string, unknown> {
  const source = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
  const projected: Record<string, unknown> = {};
  for (const key of CONVERSATION_KEYS) {
    if (key in source) projected[key] = source[key];
  }
  return projected;
}

const listMachines: OverdeckTool = {
  name: 'list_machines',
  title: 'List machines',
  description: 'List this machine and its linked machines with their state, load and capability tags.',
  scope: 'read:state',
  audience: 'any',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return routeResult(await ctx.api.request('GET', '/api/fleet/machines'));
  },
};

const listConversations: OverdeckTool = {
  name: 'list_conversations',
  title: 'List conversations',
  description: 'List recent Overdeck conversations on this machine and its linked machines (named @<machine>/<name>) with their status, harness, model, parent and pending input. approvalWaitingSince: a tool call has waited for permission since then, so the conversation is mid-turn, not finished.',
  scope: 'read:conversations',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many rows to return (default 50).' } },
  },
  async run(args, ctx) {
    const limit = optionalInteger(args, 'limit', 1, 200, 50);
    if (!limit.ok) return limit.error;
    const response = await ctx.api.request('GET', `/api/conversations?limit=${limit.value}`);
    return routeResult(response, (json) => (Array.isArray(json) ? json.map(projectConversation) : json));
  },
};

const searchConversations: OverdeckTool = {
  name: 'search_conversations',
  title: 'Search conversations',
  description: 'Search conversations on this machine and every online linked machine by title and content.',
  scope: 'read:conversations',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'The search text.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many matches to return per machine (default 20).' },
    },
    required: ['query'],
  },
  async run(args, ctx) {
    const query = requiredString(args, 'query');
    if (!query.ok) return query.error;
    const limit = optionalInteger(args, 'limit', 1, 50, 20);
    if (!limit.ok) return limit.error;
    const params = new URLSearchParams({ q: query.value, limit: String(limit.value) });
    const [local, fleet] = await Promise.all([
      ctx.api.request('GET', `/api/palette/search?${params.toString()}`),
      ctx.api.request('GET', `/api/fleet/search?${params.toString()}`),
    ]);
    if (!isOk(local)) return routeErrorResult(local);
    const localBody = local.json && typeof local.json === 'object' ? (local.json as Record<string, unknown>) : {};
    const hits: unknown[] = Array.isArray(localBody['conversations']) ? [...localBody['conversations']] : [];
    // A machine that cannot answer (or a token without fleet reach) leaves only this machine's hits.
    const machines = isOk(fleet) && fleet.json && typeof fleet.json === 'object' ? (fleet.json as { machines?: unknown }).machines : [];
    for (const machine of Array.isArray(machines) ? machines as Array<{ label?: unknown; conversations?: unknown }> : []) {
      for (const hit of Array.isArray(machine.conversations) ? machine.conversations : []) {
        hits.push({ ...(hit as Record<string, unknown>), machineLabel: machine.label });
      }
    }
    const coverage = missingHarnessText(localBody['conversationCoverage']);
    if (hits.length > 0) {
      const found = jsonResult(hits.map(projectSearchHit));
      return coverage ? { ...found, content: [...found.content, { type: 'text', text: coverage }] } : found;
    }
    // PAN-3771: block 1 stays the (empty) array; block 2 says why nothing matched.
    // PAN-6774: the index state is this machine's; linked machines are counted, not described.
    const index = isConversationIndexState(localBody['conversationIndex']) ? localBody['conversationIndex'] : null;
    const localExplanation = describeEmptyConversationSearch(query.value, index);
    const linked = Array.isArray(machines) ? (machines as Array<{ error?: unknown }>) : [];
    const failed = linked.filter((machine) => typeof machine.error === 'string').length;
    const answered = linked.length - failed;
    const parts = linked.length === 0 ? [localExplanation] : [`On this machine: ${localExplanation}`];
    if (answered > 0) {
      parts.push(answered === 1
        ? '1 linked machine also searched its conversations and found no match.'
        : `${answered} linked machines also searched their conversations and found no match.`);
    }
    if (coverage) parts.push(coverage);
    if (failed > 0) {
      parts.push(failed === 1 ? '1 linked machine could not be searched.' : `${failed} linked machines could not be searched.`);
    }
    return {
      content: [
        { type: 'text', text: JSON.stringify(hits.map(projectSearchHit), null, 2) },
        { type: 'text', text: parts.join(' ') },
      ],
    };
  },
};

/**
 * PAN-6230 FR-3: the palette's `projectKey` is the dashboard deck key
 * (`name ?? key`); a tool result names it `projectName` and gives the
 * registration key as `projectKey`. A hit without `projectRegistrationKey`
 * (a linked machine older than PAN-6230) has `projectKey: null`.
 */
function projectSearchHit(hit: unknown): unknown {
  if (!hit || typeof hit !== 'object') return hit;
  const { projectRegistrationKey, ...rest } = hit as Record<string, unknown>;
  return {
    ...rest,
    projectName: rest['projectKey'] ?? null,
    projectKey: typeof projectRegistrationKey === 'string' ? projectRegistrationKey : null,
  };
}

/** PAN-6469: the conversation spellings the messages route resolves. */
const READ_CONVERSATION_FORMS = 'read_conversation accepts a conversation name (as list_conversations returns it), the numeric id from a /conv/<id> dashboard link, or @<machine>/<name> for a conversation on a linked machine.';

const readConversation: OverdeckTool = {
  name: 'read_conversation',
  title: 'Read conversation',
  description: 'Read the messages of one conversation, in chronological order. Pass `limit` for only the newest N rows on the first read (a row is one message or one run of tool calls); pass the returned `window.cursor` as `before` to read older rows. `approvalWaitingSince` in the answer means a tool call has waited for permission since then: the conversation is mid-turn, whatever its last message says.',
  scope: 'read:conversations',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      conversation: { type: 'string', description: 'The conversation name, the numeric id from a /conv/<id> dashboard link, or @<machine>/<name> for one on a linked machine.' },
      before: { type: 'string', description: 'A page cursor from a previous read, for older messages.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many timeline rows to return (1–200). Works on the first read and with `before`; without it the first read returns the newest window (up to 75 rows).' },
    },
    required: ['conversation'],
  },
  async run(args, ctx) {
    const conversation = requiredString(args, 'conversation');
    if (!conversation.ok) return conversation.error;
    const before = optionalString(args, 'before');
    if (!before.ok) return before.error;
    const limit = optionalInteger(args, 'limit', 1, 200, undefined);
    if (!limit.ok) return limit.error;
    const params = new URLSearchParams();
    if (before.value !== undefined) params.set('before', before.value);
    if (limit.value !== undefined) params.set('limit', String(limit.value));
    const query = params.toString();
    const path = `/api/conversations/${encodeURIComponent(conversation.value)}/messages${query ? `?${query}` : ''}`;
    const response = await ctx.api.request('GET', path);
    if (response.status === 404) {
      const body = response.json && typeof response.json === 'object' ? (response.json as Record<string, unknown>) : {};
      const error = typeof body['error'] === 'string' ? body['error'] : 'Conversation not found';
      return errorResult(`HTTP 404: ${error} (looked up "${conversation.value}"). ${READ_CONVERSATION_FORMS}`);
    }
    return routeResult(response);
  },
};

/** PAN-6054 (D-6): plan usage is quota state, so read:state; the route redacts account emails (D-16). */
const getPlanUsage: OverdeckTool = {
  name: 'get_plan_usage',
  title: 'Get plan usage',
  description: 'Read plan usage: 5-hour, weekly and model-scoped limits, resets and credits for Claude and Codex accounts. Read-only; makes no model call.',
  scope: 'read:state',
  audience: 'any',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return routeResult(await ctx.api.request('GET', '/api/plan-usage'));
  },
};

export const READ_TOOLS: readonly OverdeckTool[] = [listMachines, listConversations, searchConversations, readConversation, getPlanUsage];
