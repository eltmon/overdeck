/**
 * PAN-6363: the bot task tools. An agent hands a connected bot a job with
 * `send_bot_task`; the bot finds, claims and reports it with the three bot
 * tools. `list_bots` (PAN-8186) reads the bot directory. Each proxies a `/api/bot-tasks` route with the caller's own token, so
 * the route decides who the caller is.
 *
 * Audiences (D-11): `send_bot_task` is for agent tokens and is dropped for an
 * isolated caller, whose sends the isolated-agent fence always refuses. The
 * three bot tools are listed only to a bot caller (an OAuth sign-in).
 * Scopes (D-10): listing is `read:state`; claiming and reporting are `tell`,
 * because a report puts text into the sender's conversation. A "Read only"
 * sign-in can list its tasks but needs the "Can message" level to claim or
 * report them.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DashboardApiResponse } from './dashboard-api.js';
import { errorResult, isOk, jsonResult, optionalInteger, type OverdeckTool, requiredString, routeErrorResult, routeResult } from './tool.js';

const MAX_FILES = 4;
const MAX_LINKS = 20;

/** A route error, plus the code and the candidate bots when the route named them (D-2). */
function botTaskErrorResult(response: DashboardApiResponse): CallToolResult {
  const base = routeErrorResult(response);
  const body = response.json && typeof response.json === 'object' ? (response.json as Record<string, unknown>) : {};
  const extra: Record<string, unknown> = {};
  if (typeof body['code'] === 'string') extra['code'] = body['code'];
  if (typeof body['status'] === 'string') extra['status'] = body['status'];
  if (Array.isArray(body['candidates'])) extra['candidates'] = body['candidates'];
  if (Object.keys(extra).length === 0) return base;
  const text = base.content[0]?.type === 'text' ? base.content[0].text : '';
  return errorResult(`${text}\n${JSON.stringify(extra, null, 2)}`);
}

function botTaskResult(response: DashboardApiResponse): CallToolResult {
  return isOk(response) ? jsonResult(response.json) : botTaskErrorResult(response);
}

/** An optional array of strings with at most `max` entries; `undefined` when absent. */
function optionalStrings(args: Record<string, unknown>, field: string, max: number): { ok: true; value: string[] | undefined } | { ok: false; error: CallToolResult } {
  const value = args[field];
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (!Array.isArray(value) || value.length > max || value.some((entry) => typeof entry !== 'string' || entry === '')) {
    return { ok: false, error: errorResult(`${field} must be an array of at most ${max} non-empty strings`) };
  }
  return { ok: true, value: value as string[] };
}

const sendBotTask: OverdeckTool = {
  name: 'send_bot_task',
  title: 'Send task to bot',
  description:
    'Hand a job to one of the operator\'s connected bots (an MCP client signed in to this Overdeck, such as Grok Bot, ChatGPT or Claude), '
    + 'optionally with files, and get its report back later as a message in this conversation or agent. '
    + '`bot` is a client id, the name the client registered, or its product name ("Grok Bot" registers as "Cursor"); '
    + 'if more than one bot matches, or none does, the answer lists the candidates: pick a clientId and call again. '
    + 'Each file must be a regular file inside your working directory, never inside the Overdeck home; at most 4 files, each at most 1 GiB. '
    + 'Files need a public address (the relay add-on or Tailscale Funnel). Text is 1 to 32,000 characters. '
    + 'The task expires after expiresInHours (1 to 168, default 168) if the bot never reports.',
  scope: 'tell',
  audience: 'agent',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      bot: { type: 'string', description: 'The bot: a client id (odc_...), its registered name, or its product name such as "Grok Bot".' },
      text: { type: 'string', description: 'What the bot should do, in plain words. 1 to 32,000 characters.' },
      files: { type: 'array', items: { type: 'string' }, maxItems: MAX_FILES, description: 'Paths of files inside your working directory to hand the bot.' },
      expiresInHours: { type: 'integer', minimum: 1, maximum: 168, description: 'Hours until the task expires without a report. Default 168 (7 days).' },
    },
    required: ['bot', 'text'],
  },
  async run(args, ctx) {
    const bot = requiredString(args, 'bot');
    if (!bot.ok) return bot.error;
    const text = requiredString(args, 'text');
    if (!text.ok) return text.error;
    const files = optionalStrings(args, 'files', MAX_FILES);
    if (!files.ok) return files.error;
    const expiresInHours = optionalInteger(args, 'expiresInHours', 1, 168, undefined);
    if (!expiresInHours.ok) return expiresInHours.error;
    return botTaskResult(await ctx.api.request('POST', '/api/bot-tasks', {
      bot: bot.value,
      text: text.value,
      ...(files.value ? { files: files.value } : {}),
      ...(expiresInHours.value !== undefined ? { expiresInHours: expiresInHours.value } : {}),
    }));
  },
};

const listBotTasks: OverdeckTool = {
  name: 'list_bot_tasks',
  title: 'List my Overdeck tasks',
  description:
    'Tasks your owner\'s Overdeck sent to you. Check at the start of every chat and when asked to check your Overdeck tasks. '
    + 'Each task has its text, its files, claimedAt and a notice; claim one with claim_bot_task before you work on it.',
  scope: 'read:state',
  audience: 'bot',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return routeResult(await ctx.api.request('GET', '/api/bot-tasks/inbox'));
  },
};

/** PAN-8186: the bot directory. Creating and changing bots has no tool: only the operator may. */
const listBots: OverdeckTool = {
  name: 'list_bots',
  title: 'List bots',
  description:
    'List the bots of this Overdeck. kind "managed" is a bot Overdeck keeps for a chosen computer, with its purpose, agent, projects, status and availability; '
    + 'kind "connected" is an external app that signed in. Two bots can have one name, so use the id. '
    + 'A managed bot works in chats with people: send_bot_task reaches connected bots only.',
  scope: 'read:state',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return routeResult(await ctx.api.request('GET', '/api/managed-bots'));
  },
};

const claimBotTask: OverdeckTool = {
  name: 'claim_bot_task',
  title: 'Claim an Overdeck task',
  description:
    'Claim one of your Overdeck tasks before you work on it. The answer carries a download link per file, valid until the task expires; '
    + 'a later claim gives new links and the older ones stop working. '
    + 'If the task was already claimed (reclaimed is true, or claimedAt is set), another of your chats is working on it: do not redo it unless claimedAt is more than 2 hours old. '
    + 'Needs the "Can message" sign-in level.',
  scope: 'tell',
  audience: 'bot',
  inputSchema: {
    type: 'object',
    properties: { taskId: { type: 'string', description: 'The task id from list_bot_tasks (bt_...).' } },
    required: ['taskId'],
  },
  async run(args, ctx) {
    const taskId = requiredString(args, 'taskId');
    if (!taskId.ok) return taskId.error;
    return botTaskResult(await ctx.api.request('POST', `/api/bot-tasks/${encodeURIComponent(taskId.value)}/claim`, {}));
  },
};

const reportBotTask: OverdeckTool = {
  name: 'report_bot_task',
  title: 'Report an Overdeck task',
  description:
    'Report the result of one of your Overdeck tasks; this ends the task and sends your report to whoever sent it. '
    + 'For status "done", give text (at most 32,000 characters) and links (at most 20 http or https URLs, such as the posts you made). '
    + 'For status "failed", give a reason (1 to 2,000 characters). Never put secrets in a report. '
    + 'Needs the "Can message" sign-in level.',
  scope: 'tell',
  audience: 'bot',
  inputSchema: {
    type: 'object',
    properties: {
      taskId: { type: 'string', description: 'The task id (bt_...).' },
      status: { type: 'string', enum: ['done', 'failed'], description: 'done when the job is finished, failed when it cannot be.' },
      text: { type: 'string', description: 'What you did (status done).' },
      links: { type: 'array', items: { type: 'string' }, maxItems: MAX_LINKS, description: 'URLs of what you made or posted (status done).' },
      reason: { type: 'string', description: 'Why the job failed (status failed).' },
    },
    required: ['taskId', 'status'],
  },
  async run(args, ctx) {
    const taskId = requiredString(args, 'taskId');
    if (!taskId.ok) return taskId.error;
    const status = args['status'];
    if (status !== 'done' && status !== 'failed') return errorResult("status must be 'done' or 'failed'");
    const links = optionalStrings(args, 'links', MAX_LINKS);
    if (!links.ok) return links.error;
    const body: Record<string, unknown> = { status };
    if (status === 'failed') body['reason'] = args['reason'];
    else {
      if (args['text'] !== undefined) body['text'] = args['text'];
      if (links.value) body['links'] = links.value;
    }
    return botTaskResult(await ctx.api.request('POST', `/api/bot-tasks/${encodeURIComponent(taskId.value)}/report`, body));
  },
};

export const BOT_TASK_TOOLS: readonly OverdeckTool[] = [sendBotTask, listBots, listBotTasks, claimBotTask, reportBotTask];
