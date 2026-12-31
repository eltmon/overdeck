/**
 * PreToolUse: the one event whose answer decides about a tool call. The order below is the contract
 * (PAN-8130 D-6):
 *   1. While `pan shutdown` drains, every tool call of a managed or a child session is denied.
 *   2. AskUserQuestion is denied in every session, never allowed.
 *   3. A command that would write into another tmux session is replaced, else a Flywheel issue gets its trailer.
 *   4. Overdeck's own sessions get the permission that nobody is there to give.
 * Steps 2 to 4 look at the environment alone, so they answer for a child session (PAN-7478) too;
 * only the events of an agent never come from one.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { hasLocalLink, localLinkRefusal } from '../../../src/lib/local-link-pattern.js';
import { rewriteGhIssueCreateCommand } from '../gh-issue-trailer-hook.js';
import { isObject, localTimestamp, type HookContext, type HookHandler } from '../lib/context.js';
import { activityBody, emitEvents } from '../lib/events.js';
import { appendLog } from '../lib/log.js';

const SHUTDOWN_REASON = 'Overdeck is shutting down (pan shutdown). Do not start any tool. End your turn now with one line saying where you stopped. The operator resumes this session after the restart.';

const AUTO_APPROVE_REASON = 'Overdeck autonomous pipeline agent auto-approve: headless agent-* sessions replace --dangerously-skip-permissions with this scoped PreToolUse allow hook.';

/**
 * PAN-1520: Claude Code answers AskUserQuestion wrongly by itself where its menu cannot be shown
 * (anthropics/claude-code#10229, #10400), so the call is denied and the agent asks in plain text.
 *
 * `src/lib/ask-user-question-signals.ts` reads this reason: "(PAN-1520)" or "surfaced to the
 * operator" makes the call a pending question with a dialog in the dashboard. The refusals of
 * `refusal()` hold neither, because nobody has to answer them.
 */
export const SURFACED_REASON = 'Your question has been surfaced to the operator in the Overdeck dashboard (PAN-1520), where they answer it directly. Restate the question and its options to the operator as a short plain-text message and wait for their reply (it arrives as a normal user message).';

const RESTATE = 'Restate the following to the operator as a plain-text message, listing the options as a numbered list, and wait for their normal response. Do not call AskUserQuestion again.';

function answer(fields: Record<string, unknown>): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
}

function deny(reason: string, additionalContext?: string): string {
  return answer({ permissionDecision: 'deny', permissionDecisionReason: reason, additionalContext });
}

// ── AskUserQuestion ─────────────────────────────────────────────────────────

/** A field of a question or an option. Throws on another shape, which ends the check, never the deny. */
function field(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (!isObject(value)) throw new TypeError('not an object');
  return value[key];
}

function trimmed(value: unknown): string {
  if (value === null || value === undefined || value === false) return '';
  return (typeof value === 'string' ? value : JSON.stringify(value)).trim();
}

const lengthOf = (value: string): number => [...value].length;
const lower = (value: string): string => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const PLACEHOLDER_QUESTIONS = ['placeholder', 'test', 'todo', 'tbd', 'foo', 'xxx', 'n/a', '...'];
const PLACEHOLDER_HEADERS = ['placeholder', 'todo', 'tbd', 'foo', 'xxx'];
const STATUS_ONLY = /no action (is )?(needed|required)|status (check|update) only|informational only|(this is|purely|just) (informational|an fyi|fyi)|not a decision( point)?|nothing to decide|no decision (is )?(needed|required)/i;

function decisionsOnly(why: string): string {
  return `AskUserQuestion is for decisions only (PAN-4514). Rejected: ${why}. To wait for a background task or Monitor, end your turn; its notification wakes you. To report status, write it as text.`;
}

/** Why this is no question for a person (PAN-4514, PAN-7838), or undefined. */
function refusalOf(item: unknown): string | undefined {
  const question = trimmed(field(item, 'question'));
  const header = trimmed(field(item, 'header'));
  const options = ((field(item, 'options') ?? []) as unknown[]).map((option) => ({
    label: trimmed(field(option, 'label')),
    description: trimmed(field(option, 'description')),
  }));
  const labels = options.map((option) => lower(option.label));

  if (lengthOf(question) <= 3 || PLACEHOLDER_QUESTIONS.includes(lower(question))) return decisionsOnly('placeholder question text');
  if (header && (lengthOf(header) <= 1 || PLACEHOLDER_HEADERS.includes(lower(header)))) return decisionsOnly('placeholder header');
  if (options.length < 2) return decisionsOnly('fewer than two options');
  if (new Set(labels).size < labels.length) return decisionsOnly('duplicate option labels');
  if (options.every(({ label, description }) => lengthOf(label) <= 1 && !description)) return decisionsOnly('single-letter options with no descriptions');
  if (STATUS_ONLY.test(`${question} ${header}`)) return decisionsOnly('status-only text, not a decision');
  const texts = [question, header, ...options.flatMap(({ label, description }) => [label, description])];
  return texts.some(hasLocalLink) ? localLinkRefusal('AskUserQuestion') : undefined;
}

function refusal(questions: unknown): string | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return decisionsOnly('no questions');
  try {
    return questions.map(refusalOf).find((reason) => reason !== undefined);
  } catch {
    // A shape this check does not know: the PAN-1520 deny still stands.
    return undefined;
  }
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined || value === false) return undefined;
  if (typeof value !== 'string') throw new TypeError('not a text');
  return value;
}

function questionsAsText(questions: unknown): string {
  try {
    return (questions as unknown[]).map((item) => {
      const header = textOf(field(item, 'header'));
      const options = ((field(item, 'options') ?? []) as unknown[]).map((option) => {
        const description = textOf(field(option, 'description'));
        return `  - ${textOf(field(option, 'label')) ?? '(no label)'}${description === undefined ? '' : `: ${description}`}`;
      });
      return [
        `Question: ${textOf(field(item, 'question')) ?? '(no question text)'}`,
        ...(header === undefined ? [] : [`Header: ${header}`]),
        'Options:',
        ...options,
      ].join('\n');
    }).join('\n\n');
  } catch {
    return '(failed to parse questions payload — restate your question to the operator as plain text)';
  }
}

// ── tmux ────────────────────────────────────────────────────────────────────

/**
 * PAN-1084: a work agent must not type into another agent's tmux session, for example to approve a
 * permission prompt there. Returns the failing command that replaces such a call. Only for work
 * agents (`agent-<prefix>-<number>`); all other sessions use tmux as they like.
 */
function blockedTmuxCommand(command: string, agent: string): string | undefined {
  if (!/^agent-.*[0-9]$/.test(agent) || !/\btmux\b.*\b(send-keys|paste-buffer)\b/.test(command)) return undefined;
  // Without a target, tmux writes to the agent's own pane.
  const target = [...command.matchAll(/-t[^\S\n]+(\S+)/g)].at(-1)?.[1]?.replace(/[:.].*$/, '');
  if (target === undefined || target === agent) return undefined;
  const reason = `BLOCKED: tmux send-keys/paste-buffer targeting another tmux session (${target}) is forbidden (PAN-1084). Capture the pane with tmux -L overdeck capture-pane -t <session> -p and surface the issue via pan tell instead.`;
  return `printf '%s\\n' "${reason}" >&2; false`;
}

function replacedCommand({ payload, env }: HookContext): string | undefined {
  const command = isObject(payload.tool_input) ? payload.tool_input.command : undefined;
  if (payload.tool_name !== 'Bash' || typeof command !== 'string') return undefined;
  return blockedTmuxCommand(command, env.OVERDECK_AGENT_ID ?? '') ?? rewriteGhIssueCreateCommand(command, env) ?? undefined;
}

// ── Permission ──────────────────────────────────────────────────────────────

/**
 * Overdeck's own sessions run with nobody at the terminal, so an unanswered permission prompt
 * stops them for good. Conversations too: Claude Code removed the permission mode that kept them
 * from asking, and the operator sees each command in the dashboard. A person's own `claude` has no
 * OVERDECK_AGENT_ID and keeps its prompts.
 */
const AUTO_APPROVED = /^(agent|planning|flywheel|strike|inspect|sequencer|conv)-/;

export const preToolUse: HookHandler = async (ctx) => {
  const { payload, env } = ctx;
  const agent = env.OVERDECK_AGENT_ID ?? '';
  appendLog(ctx, 'auto-approve.log', `auto-approve-hook: AGENT=${agent || 'unset'} tool=${trimmed(payload.tool_name) || 'unknown'}`);

  // PAN-5342: the session ends its turn at a tool boundary. A call that already runs goes on.
  if ((ctx.agentId || ctx.childSession) && existsSync(join(ctx.overdeckHome, 'shutdown.json'))) return deny(SHUTDOWN_REASON);

  const events = [activityBody(ctx, 'PreToolUse')];
  let output: string | undefined;
  if (payload.tool_name === 'AskUserQuestion') {
    const questions = isObject(payload.tool_input) ? payload.tool_input.questions : undefined;
    const refused = refusal(questions);
    if (refused === undefined) events.push({ kind: 'ask_user_question_blocked', timestamp: localTimestamp(ctx.now()), questions });
    output = refused === undefined ? deny(SURFACED_REASON, `${RESTATE}\n\n${questionsAsText(questions)}`) : deny(refused);
  } else {
    const allow = AUTO_APPROVED.test(agent) ? { permissionDecision: 'allow', permissionDecisionReason: AUTO_APPROVE_REASON } : {};
    const command = replacedCommand(ctx);
    // Claude Code replaces the whole input, so the other fields go back with the new command.
    const updated = command === undefined ? {} : { updatedInput: { ...(payload.tool_input as Record<string, unknown>), command } };
    const fields = { ...allow, ...updated };
    if (Object.keys(fields).length > 0) output = answer(fields);
  }
  await emitEvents(ctx, ...events);
  return output;
};
