/**
 * The write tools of the Overdeck MCP server (PAN-4649 FR-5, FR-6):
 * `send_message`, `start_conversation`, `start_worker` and (PAN-4938 FR-6,
 * FR-7) `start_issue`, `stop_conversation`, `interrupt_conversation` and
 * (PAN-5091) `resume_conversation`, (PAN-5465) `add_skills` and (PAN-5853)
 * `archive_conversation` and `unarchive_conversation`. Each proxies one
 * dashboard route; the route enforces the scope (`tell` or `operate`).
 * PAN-4651 D-4651-18: the start tools go through the fleet routes, which
 * resolve `machine` (a label, an environment id or `auto`, with `needs`) and
 * start the work on that machine; `send_message` takes `@<machine>/<name>`.
 */
import { errorResult, optionalString, requiredString, routeErrorResult, routeResult, type ArgResult, type OverdeckTool } from './tool.js';

export const MACHINE_PROPERTY = {
  type: 'string',
  description: 'Where to run: omit for this machine, a linked machine\'s label or environment id, or "auto" to place it by load.',
} as const;

export const NEEDS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  description: 'With machine "auto": capability tags the machine must have, such as docker or gpu.',
} as const;

/** `machine` and `needs` into the fleet body. */
/** PAN-8208: who gets the work, by what it can do. */
export const MATCH_PROPERTIES = {
  capabilities: { type: 'array', items: { type: 'string' }, maxItems: 32, description: 'Tags that the agent must have, all of them, such as ["mobile-qa","screenshots"]. Overdeck chooses a worker here or an external agent that has them, or refuses and says what is missing. Not with machine, needs or chrome. write:<vendor>, such as write:github, asks the one agent that may change something there; the operator approves each step, and the answer comes as a report.' },
  account: { type: 'string', description: 'With write:<vendor>: the account or organization at the vendor. Needed when it has several here.' },
  target: { type: 'string', description: 'Give the work to this agent: an id from list_agents. With capabilities it must have them too.' },
  taskType: { type: 'string', description: 'The kind of work in a word or two, such as review. The fleet policy can require capabilities for it, prefer an agent and forbid one, so it can stand without capabilities.' },
} as const;

/** Copies what is there; the route checks it, so that a wrong value is refused and never dropped. */
function copyMatch(args: Record<string, unknown>, body: Record<string, unknown>): void {
  for (const field of Object.keys(MATCH_PROPERTIES)) if (args[field] !== undefined) body[field] = args[field];
}

function copyPlacement(args: Record<string, unknown>, body: Record<string, unknown>): ArgResult<null> {
  const copied = copyOptionalStrings(args, ['machine'], body);
  if (!copied.ok) return copied;
  const needs = args['needs'];
  if (needs === undefined) return { ok: true, value: null };
  if (!Array.isArray(needs) || !needs.every((tag) => typeof tag === 'string')) return { ok: false, error: errorResult('needs must be a list of tags') };
  body['needs'] = needs;
  return { ok: true, value: null };
}

/** Copy the given optional string fields into `body`, skipping absent ones. */
function copyOptionalStrings(args: Record<string, unknown>, fields: readonly string[], body: Record<string, unknown>): ArgResult<null> {
  for (const field of fields) {
    const value = optionalString(args, field);
    if (!value.ok) return value;
    if (value.value !== undefined) body[field] = value.value;
  }
  return { ok: true, value: null };
}

const CONVERSATION_PROPERTY = {
  type: 'string',
  description: 'The conversation name, its numeric id (shown in a /conv/<id> dashboard link), or @<machine>/<name> for one on a linked machine.',
} as const;

/** PAN-6948: the forms send_message's `conversation` argument accepts, repeated in the hint a lookup-miss adds. */
const SEND_MESSAGE_FORMS = 'conversation accepts a stored name, its numeric id (from a /conv/<id> dashboard link), or @<machine>/<name> for one on a linked machine.';

const sendMessage: OverdeckTool = {
  name: 'send_message',
  title: 'Send message to conversation',
  description: 'Send a message to a running conversation, as if typed in the dashboard composer.',
  scope: 'tell',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      conversation: CONVERSATION_PROPERTY,
      message: { type: 'string', description: 'The text to send.' },
    },
    required: ['conversation', 'message'],
  },
  async run(args, ctx) {
    const conversation = requiredString(args, 'conversation');
    if (!conversation.ok) return conversation.error;
    const message = requiredString(args, 'message');
    if (!message.ok) return message.error;
    const path = `/api/conversations/${encodeURIComponent(conversation.value)}/message`;
    const response = await ctx.api.request('POST', path, { message: message.value });
    // PAN-6948: the message route also answers 404 for an unknown /pan command, so only
    // the exact "Conversation not found" body earns the lookup hint; everything else goes
    // through routeResult unchanged.
    const body = response.json && typeof response.json === 'object' ? (response.json as Record<string, unknown>) : {};
    if (response.status === 404 && body['error'] === 'Conversation not found') {
      return errorResult(`HTTP 404: Conversation not found (looked up "${conversation.value}"). ${SEND_MESSAGE_FORMS}`);
    }
    return routeResult(response);
  },
};

const startConversation: OverdeckTool = {
  name: 'start_conversation',
  title: 'Start conversation',
  description: 'Start a new conversation with a first message, on this machine or a linked one.',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'The first message.' },
      projectKey: { type: 'string', description: 'The registered project to run in; omit for the default directory.' },
      model: { type: 'string', description: 'The model id or alias; omit for the configured default.' },
      harness: { type: 'string', description: 'The agent harness, such as claude-code or codex.' },
      effort: { type: 'string', description: 'Reasoning effort: low, medium, high, xhigh or max.' },
      issueId: { type: 'string', description: 'An issue to link the conversation to.' },
      machine: MACHINE_PROPERTY,
      needs: NEEDS_PROPERTY,
    },
    required: ['message'],
  },
  async run(args, ctx) {
    const message = requiredString(args, 'message');
    if (!message.ok) return message.error;
    const body: Record<string, unknown> = { message: message.value };
    const copied = copyOptionalStrings(args, ['projectKey', 'model', 'harness', 'effort', 'issueId'], body);
    if (!copied.ok) return copied.error;
    const placed = copyPlacement(args, body);
    if (!placed.ok) return placed.error;
    return routeResult(await ctx.api.request('POST', '/api/fleet/conversations', body));
  },
};

const startWorker: OverdeckTool = {
  name: 'start_worker',
  title: 'Start worker agent',
  description: 'Start a registered worker agent on an issue whose workspace exists on the chosen machine (this one by default).',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      issueId: { type: 'string', description: 'The issue whose workspace the worker runs in.' },
      prompt: { type: 'string', description: 'The worker brief.' },
      model: { type: 'string', description: 'The model id or alias.' },
      harness: { type: 'string', description: 'The agent harness, such as claude-code or codex.' },
      effort: { type: 'string', description: 'Reasoning effort: low, medium, high, xhigh or max.' },
      readOnly: { type: 'boolean', description: 'Run in the issue workspace behind a read-only git guard.' },
      name: { type: 'string', description: 'A label for the worker.' },
      machine: MACHINE_PROPERTY,
      needs: NEEDS_PROPERTY,
      ...MATCH_PROPERTIES,
    },
    required: ['issueId', 'prompt'],
  },
  async run(args, ctx) {
    const issueId = requiredString(args, 'issueId');
    if (!issueId.ok) return issueId.error;
    const prompt = requiredString(args, 'prompt');
    if (!prompt.ok) return prompt.error;
    const body: Record<string, unknown> = { issueId: issueId.value, prompt: prompt.value };
    const copied = copyOptionalStrings(args, ['model', 'harness', 'effort'], body);
    if (!copied.ok) return copied.error;
    if (args['readOnly'] !== undefined) {
      if (typeof args['readOnly'] !== 'boolean') return errorResult('readOnly must be a boolean');
      body['readOnly'] = args['readOnly'];
    }
    const named = copyOptionalStrings(args, ['name'], body);
    if (!named.ok) return named.error;
    const placed = copyPlacement(args, body);
    if (!placed.ok) return placed.error;
    copyMatch(args, body);
    return routeResult(await ctx.api.request('POST', '/api/fleet/workers', body));
  },
};

const startIssue: OverdeckTool = {
  name: 'start_issue',
  title: 'Start issue work',
  description: 'Start an issue\'s work agent, on this machine or a linked one, through the same gates as the dashboard\'s Start button. The issue must be planned.',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      issueId: { type: 'string', description: 'The planned issue to start, such as PAN-123.' },
      model: { type: 'string', description: 'The model id or alias; omit for the configured default.' },
      harness: { type: 'string', description: 'The agent harness, such as claude-code or codex.' },
      effort: { type: 'string', description: 'Reasoning effort: low, medium, high, xhigh or max.' },
      machine: MACHINE_PROPERTY,
      needs: NEEDS_PROPERTY,
    },
    required: ['issueId'],
  },
  async run(args, ctx) {
    const issueId = requiredString(args, 'issueId');
    if (!issueId.ok) return issueId.error;
    const body: Record<string, unknown> = {};
    const copied = copyOptionalStrings(args, ['model', 'harness', 'effort'], body);
    if (!copied.ok) return copied.error;
    const placed = copyPlacement(args, body);
    if (!placed.ok) return placed.error;
    const response = await ctx.api.request('POST', `/api/fleet/issues/${encodeURIComponent(issueId.value)}/start`, body);
    if (response.status === 422) {
      const routeErrorText = routeErrorResult(response).content.map((part) => (part.type === 'text' ? part.text : '')).join('');
      return errorResult(`${routeErrorText}. If ${issueId.value} is not planned yet, run pan start ${issueId.value}, which plans first.`);
    }
    return routeResult(response);
  },
};

/** A tool that posts `{}` to `/api/conversations/<conversation>/<action>`. */
function conversationControlTool(
  name: string,
  title: string,
  action: 'stop' | 'abort' | 'archive' | 'unarchive',
  description: string,
): OverdeckTool {
  return {
    name,
    title,
    description,
    scope: 'operate',
    audience: 'any',
    inputSchema: {
      type: 'object',
      properties: { conversation: CONVERSATION_PROPERTY },
      required: ['conversation'],
    },
    async run(args, ctx) {
      const conversation = requiredString(args, 'conversation');
      if (!conversation.ok) return conversation.error;
      return routeResult(await ctx.api.request('POST', `/api/conversations/${encodeURIComponent(conversation.value)}/${action}`, {}));
    },
  };
}

const stopConversation = conversationControlTool('stop_conversation', 'Stop conversation', 'stop', 'Stop a conversation: end its agent session.');

const resumeConversation: OverdeckTool = {
  name: 'resume_conversation',
  title: 'Resume conversation',
  description: 'Resume a stopped conversation: start its agent session again on its transcript. A conversation that still runs is reattached, not started twice. By default it gets a resume message and takes a turn.',
  scope: 'operate',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      conversation: CONVERSATION_PROPERTY,
      sendResumeMessage: { type: 'boolean', description: 'false leaves out the resume message, so the conversation starts idle instead of taking a turn. Default true.' },
    },
    required: ['conversation'],
  },
  async run(args, ctx) {
    const conversation = requiredString(args, 'conversation');
    if (!conversation.ok) return conversation.error;
    const send = args['sendResumeMessage'];
    if (send !== undefined && typeof send !== 'boolean') return errorResult('sendResumeMessage must be a boolean');
    return routeResult(await ctx.api.request(
      'POST',
      `/api/conversations/${encodeURIComponent(conversation.value)}/resume`,
      send === false ? { sendResumeContract: false } : {},
    ));
  },
};

const interruptConversation = conversationControlTool(
  'interrupt_conversation',
  'Interrupt conversation turn',
  'abort',
  'Interrupts the current turn of a Pi conversation. Other harnesses answer an error; use stop_conversation to end them.',
);

const archiveConversation = conversationControlTool(
  'archive_conversation',
  'Archive conversation',
  'archive',
  'Archive a conversation: stop its agent session and hide it from the conversation list. Undo with unarchive_conversation.',
);

const unarchiveConversation = conversationControlTool(
  'unarchive_conversation',
  'Unarchive conversation',
  'unarchive',
  'Restore an archived conversation to the conversation list. It is not restarted; use resume_conversation for that.',
);

/**
 * PAN-5465 FR-10: load skill packs into a conversation. Without `conversation`
 * it posts to `/api/self/skills` (the caller's own conversation; the reload is
 * queued until the current turn ends); with it, to
 * `/api/conversations/<conversation>/skills`.
 */
const addSkills: OverdeckTool = {
  name: 'add_skills',
  title: 'Add skills to conversation',
  description: 'Load skill packs or pack skills into a conversation, by default your own. Claude Code loads them in place; from your own conversation they arrive when your current turn ends. Codex and native skills need a restart.',
  scope: 'operate',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      conversation: { type: 'string', description: 'Conversation name; omit for your own.' },
      packs: { type: 'array', items: { type: 'string' }, description: 'Pack ids, or a pack alias or author such as poteto; adds every non-opt-in skill.' },
      skills: { type: 'array', items: { type: 'string' }, description: 'pack/skill ids.' },
      restart: { type: 'boolean', description: 'Restart a named conversation that cannot load them in place.' },
    },
  },
  async run(args, ctx) {
    const conversation = optionalString(args, 'conversation');
    if (!conversation.ok) return conversation.error;
    const body: Record<string, unknown> = {};
    for (const field of ['packs', 'skills'] as const) {
      const value = args[field];
      if (value === undefined) continue;
      if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) return errorResult(`${field} must be a list of ids`);
      body[field] = value;
    }
    if (args['restart'] !== undefined) {
      if (typeof args['restart'] !== 'boolean') return errorResult('restart must be a boolean');
      body['restart'] = args['restart'];
    }
    const path = conversation.value
      ? `/api/conversations/${encodeURIComponent(conversation.value)}/skills`
      : '/api/self/skills';
    return routeResult(await ctx.api.request('POST', path, body));
  },
};

export const WRITE_TOOLS: readonly OverdeckTool[] = [sendMessage, startConversation, startWorker, startIssue, stopConversation, resumeConversation, interruptConversation, archiveConversation, unarchiveConversation, addSkills];
