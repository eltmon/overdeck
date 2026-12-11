/**
 * `pan bot tasks` (PAN-6364 WI-2): lists bot tasks from `GET /api/bot-tasks`
 * as a table or as JSON. `--bot` with a client id (`odc_…`) is the server's
 * exact filter; any other value matches the BOT column name over the rows the
 * route returns (its newest 200). `pan bot task <id>` (WI-3) shows one task
 * with its full report. See cli/bot.mdx.
 */
import { BOT_CLIENT_ID, type BotCliDeps, type BotTaskRow, callBot } from './bot-shared.js';

const REPORT_MAX_CHARS = 60;

/** A task's age in the largest whole unit: `59s`, `1m`, `47h`, `2d`. */
export function ageText(createdAt: string, now: number): string {
  const s = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 172_800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** The REPORT column: `-`, `failed: <reason>`, or the report's first line plus its link count. */
export function reportSummary(task: BotTaskRow): string {
  const { report } = task;
  if (report === null) return '-';
  let summary: string;
  if (task.status === 'failed') {
    summary = `failed: ${report.reason ?? ''}`;
  } else {
    const first = (report.text ?? '').split('\n')[0]!.trim() || '(no text)';
    const n = report.links.length;
    summary = n > 0 ? `${first} (${n} ${n === 1 ? 'link' : 'links'})` : first;
  }
  return summary.length > REPORT_MAX_CHARS ? `${summary.slice(0, REPORT_MAX_CHARS - 1)}…` : summary;
}

export async function runBotTasks(deps: BotCliDeps, options: { bot?: string; json?: boolean }): Promise<number> {
  const byClientId = options.bot !== undefined && BOT_CLIENT_ID.test(options.bot);
  const path = byClientId ? `/api/bot-tasks?bot=${encodeURIComponent(options.bot!)}` : '/api/bot-tasks';
  const response = await callBot(deps, path, { method: 'GET' });
  if (response === 1) return 1;
  let { tasks } = await response.json() as { tasks: BotTaskRow[] };
  if (options.bot !== undefined && !byClientId) {
    const name = options.bot.trim().toLowerCase();
    tasks = tasks.filter((task) => task.bot.name.toLowerCase() === name);
  }
  if (options.json) {
    deps.stdout(JSON.stringify(tasks, null, 2));
    return 0;
  }
  if (tasks.length === 0) {
    deps.stdout(options.bot !== undefined ? `No bot tasks for ${options.bot}.` : 'No bot tasks.');
    return 0;
  }
  const header = ['ID', 'STATUS', 'BOT', 'SENDER', 'AGE', 'REPORT'];
  const rows = tasks.map((task) => [task.id, task.status, task.bot.name, task.sender.label, ageText(task.createdAt, deps.now()), reportSummary(task)]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  deps.stdout(line(header));
  for (const row of rows) deps.stdout(line(row));
  return 0;
}

function field(label: string, value: string): string {
  return `${`${label}:`.padEnd(11)}${value}`;
}

/** `pan bot task <id>` (WI-3): one task with its full report, or the task as JSON. */
export async function runBotTask(deps: BotCliDeps, id: string, options: { json?: boolean }): Promise<number> {
  const response = await callBot(deps, `/api/bot-tasks/${encodeURIComponent(id)}`, { method: 'GET' });
  if (response === 1) return 1;
  const { task } = await response.json() as { task: BotTaskRow };
  if (options.json) {
    deps.stdout(JSON.stringify(task, null, 2));
    return 0;
  }
  deps.stdout(field('Task', task.id));
  deps.stdout(field('Status', task.status));
  deps.stdout(field('Bot', `${task.bot.name} (${task.bot.clientId})`));
  deps.stdout(field('Sender', task.sender.kind === 'operator' ? 'operator' : `${task.sender.kind} ${task.sender.label}`));
  deps.stdout(field('Created', task.createdAt));
  deps.stdout(field('Expires', task.expiresAt));
  deps.stdout(field('Claimed', task.claimedAt ?? '-'));
  deps.stdout(field('Reported', task.reportedAt ?? '-'));
  deps.stdout(field('Delivery', task.delivery.error ? `${task.delivery.state} (${task.delivery.error})` : task.delivery.state));
  if (task.files.length === 0) {
    deps.stdout(field('Files', 'none'));
  } else {
    deps.stdout('Files:');
    for (const file of task.files) deps.stdout(`  ${file.index}. ${file.name} (${file.bytes} bytes)`);
  }
  deps.stdout('Text:');
  for (const line of task.text.split('\n')) deps.stdout(`  ${line}`);
  const { report } = task;
  if (report !== null) {
    deps.stdout('Report:');
    if (report.text) for (const line of report.text.split('\n')) deps.stdout(`  ${line}`);
    else deps.stdout('  (no text)');
    if (report.links.length > 0) {
      deps.stdout('Links:');
      for (const link of report.links) deps.stdout(`  - ${link}`);
    }
    if (report.reason) deps.stdout(field('Reason', report.reason));
  }
  return 0;
}
