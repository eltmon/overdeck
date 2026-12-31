/**
 * PAN-8130: what one start of the hook program knows about its event. Every handler in `events/`
 * gets this and returns the text for stdout, or nothing.
 *
 * Only `node:` modules in this folder: the program runs on every tool call, from a folder
 * without node_modules.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { resolveIdentity } from './identity.js';

export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SubagentStop',
  'SessionStart',
  'Notification',
  'UserPromptSubmit',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** The JSON object of stdin; `{}` when stdin holds no JSON object. */
export type HookPayload = Record<string, unknown>;

export interface HookContext {
  event: HookEvent;
  payload: HookPayload;
  /** stdin as it came. */
  raw: string;
  env: NodeJS.ProcessEnv;
  overdeckHome: string;
  /** The agent this session speaks for. Null in a session that is no agent's, and in a child session. */
  agentId: string | null;
  /** A Claude Code that an agent started itself (PAN-7478): it must not speak for the agent. */
  childSession: boolean;
  now: () => Date;
}

export type HookHandler = (ctx: HookContext) => Promise<string | undefined>;

export function overdeckHomeOf(env: NodeJS.ProcessEnv): string {
  return env.OVERDECK_HOME || join(homedir(), '.overdeck');
}

export function agentDir(ctx: HookContext, agentId: string): string {
  return join(ctx.overdeckHome, 'agents', agentId);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The first of these payload fields that holds a text, else an empty one. */
export function payloadText(ctx: Pick<HookContext, 'payload'>, ...fields: readonly string[]): string {
  return fields.map((name) => ctx.payload[name]).find((value): value is string => typeof value === 'string' && value !== '') ?? '';
}

function parsePayload(raw: string): HookPayload {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function createContext(
  event: HookEvent,
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): Promise<HookContext> {
  const overdeckHome = overdeckHomeOf(env);
  return { event, payload: parsePayload(raw), raw, env, overdeckHome, now, ...(await resolveIdentity(env, overdeckHome)) };
}

/** Local time with its offset, like `date -Iseconds`: 2026-12-23T21:53:18-05:00. */
export function localTimestamp(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const size = Math.abs(offset);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
    + `T${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
    + `${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}
