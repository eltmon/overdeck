/**
 * `pan bot tell <bot> <task>` (PAN-6364 WI-1): sends a bot task through
 * `POST /api/bot-tasks`. Relative `--file` paths are made absolute against the
 * CLI's cwd, because the server resolves a root sender's relative path in the
 * dashboard's cwd. The sender defaults to `$OVERDECK_AGENT_ID`, then
 * `$OVERDECK_CONVERSATION` (a `conv-<name>` session read as `<name>`), else
 * the operator. See cli/bot.mdx.
 */
import { resolve } from 'node:path';

import { isIsolatedAgentContext } from '../../lib/dashboard-client/agent-credential.js';
import { type BotCliDeps, type BotTaskRow, callBot } from './bot-shared.js';

export interface BotTellOptions { file?: string[]; expires?: string; from?: string }

type FromSource = '--from' | 'OVERDECK_AGENT_ID' | 'OVERDECK_CONVERSATION';

/** D-4: who the task is from, where that came from, and the raw value for the D-5 hint. */
function senderOf(deps: BotCliDeps, explicit: string | undefined): { from: string; source: FromSource; raw: string } | null {
  const typed = explicit?.trim();
  if (typed) return { from: typed, source: '--from', raw: typed };
  if (isIsolatedAgentContext(deps.env)) return null;
  for (const source of ['OVERDECK_AGENT_ID', 'OVERDECK_CONVERSATION'] as const) {
    const raw = deps.env[source]?.trim();
    if (raw) return { from: raw.startsWith('conv-') ? raw.slice('conv-'.length) : raw, source, raw };
  }
  return null;
}

export async function runBotTell(deps: BotCliDeps, bot: string, text: string, options: BotTellOptions): Promise<number> {
  const expires = options.expires?.trim();
  if (expires !== undefined && !/^\d+$/.test(expires)) {
    deps.stderr('--expires takes a whole number of hours from 1 to 168.');
    return 1;
  }
  const files = (options.file ?? []).map((value) => resolve(deps.cwd, value));
  const sender = senderOf(deps, options.from);
  const body = {
    bot,
    text,
    ...(files.length > 0 ? { files } : {}),
    ...(expires !== undefined ? { expiresInHours: Number(expires) } : {}),
    ...(sender ? { from: sender.from } : {}),
  };
  const response = await callBot(deps, '/api/bot-tasks', { method: 'POST', body }, (refusal) => {
    if (refusal?.code !== 'unknown-sender' || !sender || sender.source === '--from') return;
    // `${'$'}` prints the shell variable's sigil; a bare `$${` reads as money formatting to lint (PAN-6010).
    deps.stderr(`${'$'}${sender.source} is "${sender.raw}", which names no conversation or agent. Pass --from <conversation-or-agent>, or clear the variable to send as the operator.`);
  });
  if (response === 1) return 1;
  const { task } = await response.json() as { task: BotTaskRow };
  deps.stdout(`Sent bot task ${task.id} to ${task.bot.name}; status ${task.status}.`);
  deps.stdout(task.sender.kind === 'operator'
    ? `Its report is not delivered to anyone; read it with: pan bot task ${task.id}`
    : `Its report will arrive as a message to ${task.sender.label}.`);
  return 0;
}
