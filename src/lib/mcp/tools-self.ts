/**
 * Agent-only tools over the self routes (PAN-4927 W-SELF1, D-10, D-12).
 * `wait_job` waits on a job a self tool started, in chunks of at most 50 s;
 * the route builds the answer, including `next`, and the tool passes it
 * through. W-SELF2 adds the workflow tools: task_claim, task_done,
 * task_block, done, handoff, worker_report; each posts to its `/api/self/`
 * route and passes the job answer through. `request_secret` and
 * `secret_wait` (PAN-4941 W-SEC1) ask the operator for a secret through the
 * dashboard and wait for the answer: the value lands in a 0600 file and
 * never passes through a tool argument or result. `link_machine` and
 * `link_machine_wait` (PAN-4942 W-LINK1) ask the operator to link a machine
 * through a dashboard card and wait for the linked machine's label: no
 * pairing code or link ever reaches the agent. `memory_add` and
 * `memory_search` (PAN-4940 W-MEM1) run `pan memory add` and `pan memory
 * search --facts` as jobs. `ask_operator` and `resolve_question` (PAN-7201)
 * ask the operator a question without stopping, and close it.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { errorResult, type McpToolContext, optionalInteger, optionalString, type OverdeckTool, requiredString, routeResult, WAIT_CHUNK_MS } from './tool.js';

async function postSelf(ctx: McpToolContext, path: string, body: Record<string, unknown>): Promise<CallToolResult> {
  return routeResult(await ctx.api.request('POST', path, body));
}

const waitJob: OverdeckTool = {
  name: 'wait_job',
  title: 'Wait for job',
  description:
    'Wait up to 50 s for a job another Overdeck tool started. Answers status "done" with exitCode, stdout and stderr, or status "running" with next: call next again. Never sleep or poll. Jobs live in dashboard memory, so a dashboard restart forgets them.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { jobId: { type: 'string', description: 'The jobId a tool returned.' } },
    required: ['jobId'],
  },
  async run(args, ctx) {
    const jobId = requiredString(args, 'jobId');
    if (!jobId.ok) return jobId.error;
    return routeResult(await ctx.api.request('GET', `/api/self/jobs/${encodeURIComponent(jobId.value)}/wait?timeoutMs=${WAIT_CHUNK_MS}`));
  },
};

const taskClaim: OverdeckTool = {
  name: 'task_claim',
  title: 'Claim checklist item',
  description:
    'Claim a checklist item of your issue before you start it (runs pan task claim). Answers status "done" with exitCode and stdout (the item state as JSON), or status "running" with next: call next. A non-zero exitCode means pan refused; stderr says why.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { itemId: { type: 'string', description: 'The checklist item id to claim.' } },
    required: ['itemId'],
  },
  async run(args, ctx) {
    const itemId = requiredString(args, 'itemId');
    if (!itemId.ok) return itemId.error;
    return postSelf(ctx, '/api/self/tasks/claim', { itemId: itemId.value });
  },
};

const taskDone: OverdeckTool = {
  name: 'task_done',
  title: 'Mark checklist items done',
  description:
    'Mark checklist items done (runs pan task done). An item closes in one of three ways: a pushed commit with the body line "Item: <id>"; that commit while still local, when the project sets push_policy: operator (only the operator pushes); or, for a research or decision item, evidence (a document path) or result (a written decision) with no commit, never both. Put the item and its acceptance-criterion ids (<item>.ac1, <item>.ac2, ...) on the item\'s commit and close them all with one call through itemIds. If any id fails, nothing is recorded and stderr names each one. Answers status "done" with exitCode and stdout, or status "running" with next: call next. A non-zero exitCode means pan refused; stderr says why.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: { type: 'string', description: 'One checklist item id to mark done.' },
      itemIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 500, description: 'Several checklist item ids to mark done in one call, for example an item and its <item>.acN ids.' },
      evidence: { type: 'string', description: 'Research or decision items only: the path of the document that closes them (an existing, non-empty file).' },
      result: { type: 'string', description: 'Research or decision items only: the written result that closes them (1 to 4000 characters).' },
    },
  },
  async run(args, ctx) {
    if (args['evidence'] !== undefined && args['result'] !== undefined) return errorResult('pass evidence or result, not both');
    const closing: Record<string, string> = {};
    for (const field of ['evidence', 'result'] as const) {
      const value = args[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) return errorResult(`${field} must be a non-empty string`);
      closing[field] = value;
    }
    const itemIds = args['itemIds'];
    if (itemIds !== undefined) {
      if (args['itemId'] !== undefined) return errorResult('pass itemId or itemIds, not both');
      if (!Array.isArray(itemIds) || itemIds.length === 0 || itemIds.some((value) => typeof value !== 'string')) {
        return errorResult('itemIds must be a non-empty list of strings');
      }
      return postSelf(ctx, '/api/self/tasks/done', { itemIds, ...closing });
    }
    const itemId = requiredString(args, 'itemId');
    if (!itemId.ok) return itemId.error;
    return postSelf(ctx, '/api/self/tasks/done', { itemId: itemId.value, ...closing });
  },
};

const taskBlock: OverdeckTool = {
  name: 'task_block',
  title: 'Mark checklist item blocked',
  description:
    'Mark a checklist item blocked (runs pan task block). Pass on: the issues or PRs it waits on (PAN-123, #45, owner/repo#45 or a PR URL); Overdeck wakes you when all have merged. Answers like task_claim.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: { type: 'string', description: 'The checklist item id to block.' },
      on: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Issues or PRs this item waits on.' },
    },
    required: ['itemId'],
  },
  async run(args, ctx) {
    const itemId = requiredString(args, 'itemId');
    if (!itemId.ok) return itemId.error;
    const on = args['on'];
    if (on !== undefined && (!Array.isArray(on) || on.some((value) => typeof value !== 'string'))) {
      return errorResult('on must be a list of strings');
    }
    return postSelf(ctx, '/api/self/tasks/block', { itemId: itemId.value, ...(on !== undefined ? { on } : {}) });
  },
};

const done: OverdeckTool = {
  name: 'done',
  title: 'Signal work complete',
  description:
    'Signal that your issue\'s work is complete (runs pan done): looks for a merge conflict, commits pending plan files, merges the target branch in, runs the contract checks, pushes, opens or updates the PR, moves the tracker to In Review and starts review. It usually takes longer than 50 s, so expect status "running" and call next. A non-zero exitCode means a completion check failed; stderr says what to fix. Call task_done for every item first.',
  scope: 'operate',
  audience: 'agent',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return postSelf(ctx, '/api/self/done', {});
  },
};

const handoff: OverdeckTool = {
  name: 'handoff',
  title: 'Hand off conversation',
  description:
    'Hand your conversation off to a new conversation that continues the work (runs pan handoff self). focus steers the new conversation; keep it short and point at a file for a long brief (at most 10,000 characters). Works from a conversation or a review, test or ship run; a work agent has no conversation and gets exitCode 1. Usually answers status "running": call next.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      focus: { type: 'string', maxLength: 10_000, description: 'What the new conversation should do.' },
      title: { type: 'string', maxLength: 200, description: 'The new conversation\'s name.' },
    },
    required: ['focus'],
  },
  async run(args, ctx) {
    const focus = requiredString(args, 'focus');
    if (!focus.ok) return focus.error;
    const title = optionalString(args, 'title');
    if (!title.ok) return title.error;
    return postSelf(ctx, '/api/self/handoff', { focus: focus.value, ...(title.value !== undefined ? { title: title.value } : {}) });
  },
};

const workerReport: OverdeckTool = {
  name: 'worker_report',
  title: 'Record worker report',
  description:
    'Record your report as a worker, in Markdown, for the agent that started you (runs pan worker report). status: done, blocked or failed. Only worker agents can call it. Answers like task_claim.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['done', 'blocked', 'failed'] },
      report: { type: 'string', description: 'Your report, in Markdown.' },
    },
    required: ['status', 'report'],
  },
  async run(args, ctx) {
    const status = requiredString(args, 'status');
    if (!status.ok) return status.error;
    const report = requiredString(args, 'report');
    if (!report.ok) return report.error;
    return postSelf(ctx, '/api/self/worker-report', { status: status.value, report: report.value });
  },
};

const requestSecret: OverdeckTool = {
  name: 'request_secret',
  title: 'Request secret',
  description:
    'Ask the operator for a secret (an API key or password). The operator types it into the Overdeck dashboard; the value never passes through this conversation. name is an environment-variable-style name such as OPENAI_API_KEY; prompt (at most 300 characters) says what it is for. Give the public address of the page that shows or creates the secret as url: the operator gets a button that opens it in their own browser. Then call next (secret_wait). The keyRef of a custom gateway (GATEWAY_<NAME>_KEY) as name stores that gateway\'s key; you get no file. Never ask for a secret in chat and never put one in a tool argument.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'An environment-variable-style name, for example OPENAI_API_KEY.' },
      prompt: { type: 'string', description: 'What the secret is for, at most 300 characters.' },
      url: { type: 'string', maxLength: 2048, description: 'The public http(s) address of the page that shows or creates the secret. Never a localhost link.' },
      timeoutMs: { type: 'integer', minimum: 60_000, maximum: 3_600_000, description: 'How long the request stays open; default 600000 (10 minutes), or 3600000 (60 minutes) with url.' },
    },
    required: ['name', 'prompt'],
  },
  async run(args, ctx) {
    const name = requiredString(args, 'name');
    if (!name.ok) return name.error;
    const prompt = requiredString(args, 'prompt');
    if (!prompt.ok) return prompt.error;
    const url = optionalString(args, 'url');
    if (!url.ok) return url.error;
    const timeoutMs = optionalInteger(args, 'timeoutMs', 60_000, 3_600_000, undefined);
    if (!timeoutMs.ok) return timeoutMs.error;
    return routeResult(await ctx.api.request('POST', '/api/self/secret-requests', {
      name: name.value,
      prompt: prompt.value,
      ...(url.value ? { url: url.value } : {}),
      ...(timeoutMs.value ? { timeoutMs: timeoutMs.value } : {}),
    }));
  },
};

const secretWait: OverdeckTool = {
  name: 'secret_wait',
  title: 'Wait for secret',
  description:
    'Wait up to 50 s for the operator to answer a request_secret call. Answers status "pending" with next: call next again, never sleep or poll. On "delivered" it answers file, a private 0600 file holding the value: read it in your shell straight into the program that needs it, for example KEY="$(cat <file>)" some-command; never print, echo or cat it to the terminal, and never pass it in a tool argument. "declined" or "expired" means you get no secret. An unknown request (HTTP 404) means it expired while the dashboard was down or ended over an hour ago: call request_secret again.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { requestId: { type: 'string', description: 'The requestId request_secret returned.' } },
    required: ['requestId'],
  },
  async run(args, ctx) {
    const requestId = requiredString(args, 'requestId');
    if (!requestId.ok) return requestId.error;
    return routeResult(await ctx.api.request('GET', `/api/self/secret-requests/${encodeURIComponent(requestId.value)}/wait?timeoutMs=${WAIT_CHUNK_MS}`));
  },
};

const linkMachine: OverdeckTool = {
  name: 'link_machine',
  title: 'Request machine link',
  description:
    'Ask the operator to link another machine to this Overdeck, when they name a machine that is not linked yet. hint (1 to 200 characters) is how they named it, for example "my desk Mac". The dashboard shows a card; the operator links the machine through that card\'s Link a machine… button. You never see or handle a pairing code or link: never ask the operator for one. Then call next (link_machine_wait).',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { hint: { type: 'string', maxLength: 200, description: 'The operator\'s words for the machine.' } },
    required: ['hint'],
  },
  async run(args, ctx) {
    const hint = requiredString(args, 'hint');
    if (!hint.ok) return hint.error;
    return routeResult(await ctx.api.request('POST', '/api/self/machine-link-requests', { hint: hint.value }));
  },
};

const linkMachineWait: OverdeckTool = {
  name: 'link_machine_wait',
  title: 'Wait for machine link',
  description:
    'Wait up to 50 s for the operator to link the machine a link_machine call asked for. Answers status "pending" with next: call next again, never sleep or poll. On "linked" it answers machine { environmentId, label }: pass the label as machine to delegate_task, start_worker or start_conversation. "declined" or "expired" means no machine was linked for you. An unknown request (HTTP 404) means it expired while the dashboard was down or ended over an hour ago: call link_machine again.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { requestId: { type: 'string', description: 'The requestId link_machine returned.' } },
    required: ['requestId'],
  },
  async run(args, ctx) {
    const requestId = requiredString(args, 'requestId');
    if (!requestId.ok) return requestId.error;
    return routeResult(await ctx.api.request('GET', `/api/self/machine-link-requests/${encodeURIComponent(requestId.value)}/wait?timeoutMs=${WAIT_CHUNK_MS}`));
  },
};

const memoryAdd: OverdeckTool = {
  name: 'memory_add',
  title: 'Add memory fact',
  description:
    'Record a durable fact in Overdeck memory (runs pan memory add in your checkout). type: feedback (a correction or working agreement), project (a non-obvious project truth), reference (a pointer to something outside the repo) or user (about the operator). description is the one-line index entry, at most 200 characters; body holds the fact, then **Why:** and **How to apply:** lines. store: project (default; your checkout\'s .overdeck/memory/), user (the operator\'s store, default for type user) or machine (this machine only). citations names what backs the fact, so that others can check it; give one with every project and reference fact. A reference that is not found refuses the fact. A project fact is written uncommitted: commit .overdeck/memory/<id>.md with your work, or pan done refuses. Answers status "done" with exitCode and stdout ({ file }), or status "running" with next: call next. A non-zero exitCode means pan refused and nothing was saved (a git-ignored project store, an existing id, secret-like text, a home-directory path, a citation that is not found); stderr says why.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,79}$', description: 'A short kebab-case id, unique within the store.' },
      type: { type: 'string', enum: ['feedback', 'project', 'reference', 'user'], description: 'The fact type.' },
      description: { type: 'string', maxLength: 200, description: 'One-line index entry, at most 200 characters.' },
      title: { type: 'string', maxLength: 200, description: 'A short title (defaults to the id).' },
      body: { type: 'string', maxLength: 16_384, description: 'The fact body: the rule, then **Why:** and **How to apply:** lines.' },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Optional tags.' },
      citations: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 10,
        description: 'What backs the fact, each one of: a path in your checkout with lines (src/x.ts:183 or src/x.ts:183-186, already committed; project facts only), issue:PAN-123, pr:7940, commit:<sha>, an https:// address without a token, conversation:<name> or conversation:<name>#<message id>. No spaces.',
      },
      store: { type: 'string', enum: ['project', 'user', 'machine'], description: 'Which store to write to.' },
    },
    required: ['id', 'type', 'description'],
  },
  async run(args, ctx) {
    const id = requiredString(args, 'id');
    if (!id.ok) return id.error;
    const type = requiredString(args, 'type');
    if (!type.ok) return type.error;
    const description = requiredString(args, 'description');
    if (!description.ok) return description.error;
    const title = optionalString(args, 'title');
    if (!title.ok) return title.error;
    const body = optionalString(args, 'body');
    if (!body.ok) return body.error;
    const store = optionalString(args, 'store');
    if (!store.ok) return store.error;
    if (args.tags !== undefined && !(Array.isArray(args.tags) && args.tags.every((tag) => typeof tag === 'string'))) {
      return errorResult('tags must be a list of strings');
    }
    const tags = args.tags as string[] | undefined;
    if (args.citations !== undefined && !(Array.isArray(args.citations) && args.citations.every((entry) => typeof entry === 'string'))) {
      return errorResult('citations must be a list of strings');
    }
    const citations = args.citations as string[] | undefined;
    return routeResult(await ctx.api.request('POST', '/api/self/memory/facts', {
      id: id.value,
      type: type.value,
      description: description.value,
      ...(title.value !== undefined ? { title: title.value } : {}),
      ...(body.value !== undefined ? { body: body.value } : {}),
      ...(tags ? { tags } : {}),
      ...(citations ? { citations } : {}),
      ...(store.value !== undefined ? { store: store.value } : {}),
    }));
  },
};

const memorySearch: OverdeckTool = {
  name: 'memory_search',
  title: 'Search memory',
  description:
    'Search Overdeck memory (runs pan memory search --facts in your checkout). Returns facts: up to 5 matching curated facts from this checkout\'s store (the one memory_add writes), the operator store and the machine store, each { scope, type, id, title, description, tags, file } with no body; and observations: matching automatically extracted session records from your project, each a short summary without the full narrative. query is the search text, at most 500 characters; limit (default 10, max 20) bounds the observations. Answers status "done" with exitCode and stdout (the { facts, observations } JSON), or status "running" with next: call next.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 500, description: 'Search text, at most 500 characters.' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum observations to return; default 10.' },
    },
    required: ['query'],
  },
  async run(args, ctx) {
    const query = requiredString(args, 'query');
    if (!query.ok) return query.error;
    const limit = optionalInteger(args, 'limit', 1, 20, undefined);
    if (!limit.ok) return limit.error;
    return routeResult(await ctx.api.request('POST', '/api/self/memory/search', {
      query: query.value,
      ...(limit.value !== undefined ? { limit: limit.value } : {}),
    }));
  },
};

const QUESTION_ID = { type: 'string', description: 'The id ask_operator returned, for example q-1a2b3c4d.' } as const;

const askOperator: OverdeckTool = {
  name: 'ask_operator',
  title: 'Ask the operator',
  description:
    'Ask the operator a question without stopping: it shows as a card with your choices under Needs you, this call returns its id at once, and you carry on. The choice arrives later as a normal message. Set recommended when you have a view, and careful when the question is about deleting, publishing or money. If it is answered another way, call resolve_question.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 120, description: 'The question, short and complete on its own.' },
      context: { type: 'string', maxLength: 600, description: 'One or two sentences of background for someone who has not read this conversation.' },
      choices: {
        type: 'array',
        minItems: 2,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', maxLength: 80 },
            effect: { type: 'string', maxLength: 240, description: 'What happens when it is picked.' },
          },
          required: ['label', 'effect'],
        },
      },
      recommended: { type: 'integer', minimum: 0, maximum: 3, description: 'Index of the choice you recommend, from 0.' },
      careful: { type: 'boolean', description: 'About deleting, publishing or money: always answered on its own.' },
      link: { type: 'string', description: 'An http or https page that helps to decide.' },
      allowFreeAnswer: { type: 'boolean', description: 'Whether the operator may type another answer; default true.' },
    },
    required: ['title', 'context', 'choices'],
  },
  async run(args, ctx) {
    const { title, context, choices, recommended, careful, link, allowFreeAnswer } = args;
    return postSelf(ctx, '/api/questions', { title, context, choices, recommended, careful, link, allowFreeAnswer });
  },
};

const resolveQuestion: OverdeckTool = {
  name: 'resolve_question',
  title: 'Close a question',
  description: 'Close a question you asked with ask_operator, or with Codex\'s own request_user_input_async, because it was answered in the chat or no longer matters. Its card disappears. pan ask list shows the ids of your open questions.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: { type: 'object', properties: { questionId: QUESTION_ID }, required: ['questionId'] },
  async run(args, ctx) {
    const questionId = requiredString(args, 'questionId');
    if (!questionId.ok) return questionId.error;
    return postSelf(ctx, `/api/questions/${encodeURIComponent(questionId.value)}/resolve`, {});
  },
};

export const SELF_TOOLS: readonly OverdeckTool[] = [
  askOperator,
  resolveQuestion,
  waitJob,
  taskClaim,
  taskDone,
  taskBlock,
  done,
  handoff,
  workerReport,
  requestSecret,
  secretWait,
  linkMachine,
  linkMachineWait,
  memoryAdd,
  memorySearch,
];
