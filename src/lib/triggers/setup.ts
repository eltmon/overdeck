/**
 * Trigger setup helpers shared by `pan triggers` and `/api/triggers`
 * (PAN-4648 D-2, D-9, D-13).
 *
 * - The Funnel command: Tailscale Funnel on port 8443, mounted at `/hooks`
 *   only, so a dashboard served by Tailscale Serve on 443 stays private.
 *   Settings runs it (`tailscale/funnel.ts`, PAN-8471).
 * - The Funnel base URL: `https://<host>:8443` when a trusted origin's host
 *   ends in `.ts.net`, else null (callers show the placeholder).
 * - Target resolution: a conversation is accepted by name or numeric id and
 *   stored by name; a project key must be registered. A Jira target
 *   (PAN-6508) must name a registered project tracked in Jira. One Jira
 *   trigger serves every project that shares the prefix (PAN-7807), so a
 *   second one for another of them is refused; its allowed people are resolved to Jira ids through the
 *   project's own Jira credentials, `me` being the token owner.
 *   A bot rule (PAN-8192) must wait for a webhook.
 * - The two Jira automation rules an operator pastes into Jira
 *   (`jiraAutomationRules`), shared by the CLI, the docs and the tests.
 */
import { Effect } from 'effect';
import { getConversationById, getConversationByName } from '../overdeck/conversations.js';
import { getIssuePrefix, getProjectSync, projectsForPrefix } from '../projects.js';
import type { JiraActor } from '../tracker/jira.js';
import { listTriggers, type JiraTriggerTarget, type TriggerTarget } from './store.js';

export const TRIGGER_FUNNEL_PORT = 8443;
/** The paths of port 8443 that triggers need. */
export const TRIGGER_MOUNTS = ['/hooks'] as const;
export const TRIGGER_FUNNEL_PLACEHOLDER_BASE = `https://<machine>.<tailnet>.ts.net:${TRIGGER_FUNNEL_PORT}`;

/** The dashboard API port, resolved the way the server resolves it. */
export function triggerDashboardPort(): number {
  const port = Number.parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  return Number.isNaN(port) ? 3011 : port;
}

/** Arguments that publish one path of this dashboard on port 8443. `tailscale/funnel.ts` runs them. */
export function funnelMountArgs(mount: string, port: number): string[] {
  return ['funnel', '--bg', `--https=${TRIGGER_FUNNEL_PORT}`, `--set-path=${mount}`, `http://127.0.0.1:${port}${mount}`];
}

export function funnelMountOffArgs(mount: string): string[] {
  return ['funnel', `--https=${TRIGGER_FUNNEL_PORT}`, `--set-path=${mount}`, 'off'];
}

export function triggerFunnelCommand(port = triggerDashboardPort()): string {
  return ['tailscale', ...funnelMountArgs(TRIGGER_MOUNTS[0], port)].join(' ');
}

export function triggerFunnelOffCommand(): string {
  return ['tailscale', ...funnelMountOffArgs(TRIGGER_MOUNTS[0])].join(' ');
}

/** `https://<host>:8443` for the first trusted origin on a `.ts.net` host, else null. */
export function triggerFunnelBaseUrl(origins: readonly string[]): string | null {
  for (const origin of origins) {
    try {
      const host = new URL(origin).hostname.toLowerCase();
      if (host.endsWith('.ts.net')) return `https://${host}:${TRIGGER_FUNNEL_PORT}`;
    } catch {
      // Not a URL; skip it.
    }
  }
  return null;
}

/**
 * A resolved target. `tokenOwnerAllowed` is true only for a Jira target whose allowed people
 * include the account that owns the Jira token (PAN-6508 D-18: callers print a warning).
 */
export type ResolvedTriggerTarget = { ok: true; target: TriggerTarget; tokenOwnerAllowed: boolean } | { ok: false; error: string };

export const JIRA_DEFAULT_START_LABEL = 'overdeck';
const JIRA_START_LABEL_PATTERN = /^[^\s]{1,64}$/;
const JIRA_ALLOW_MAX = 50;
const JIRA_CANDIDATES_SHOWN = 5;

/** The part of JiraTracker target resolution reads. */
type JiraUserLookup = {
  currentUser(): Effect.Effect<JiraActor, unknown>;
  findUsers(query: string): Effect.Effect<JiraActor[], unknown>;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One `--allow` value to one Jira user: `me`, an exact id, a single match, or an exact display name. */
async function resolveJiraActor(value: string, owner: JiraActor, tracker: JiraUserLookup): Promise<JiraActor | string> {
  if (value === 'me') return owner;
  let users: JiraActor[];
  try {
    users = await Effect.runPromise(tracker.findUsers(value));
  } catch (error) {
    return `Jira user search for "${value}" failed: ${errorText(error)}`;
  }
  const byId = users.find((user) => user.id === value);
  if (byId) return byId;
  if (users.length === 1) return users[0]!;
  if (users.length === 0) return `No Jira user matches "${value}".`;
  const exact = users.filter((user) => user.name.toLowerCase() === value.toLowerCase());
  if (exact.length === 1) return exact[0]!;
  const shown = users.slice(0, JIRA_CANDIDATES_SHOWN).map((user) => `${user.name} (${user.id})`).join(', ');
  const more = users.length > JIRA_CANDIDATES_SHOWN ? `, and ${users.length - JIRA_CANDIDATES_SHOWN} more` : '';
  return `"${value}" matches several Jira users: ${shown}${more}. Pass one id with --allow.`;
}

/** The Jira target checks of PAN-6508 WI-3, in order, each with its own error text. */
async function resolveJiraTarget(t: Record<string, unknown>): Promise<ResolvedTriggerTarget> {
  const projectKey = typeof t.projectKey === 'string' ? t.projectKey.trim() : '';
  const project = projectKey ? getProjectSync(projectKey) : null;
  if (!project) return { ok: false, error: `No registered project "${projectKey}".` };
  if (project.tracker !== 'jira') {
    return { ok: false, error: `Project "${projectKey}" is not tracked in Jira (tracker: ${project.tracker ?? 'not set'}).` };
  }
  const prefix = getIssuePrefix(project);
  if (!prefix) return { ok: false, error: `Project "${projectKey}" has no issue_prefix; Jira uses it as the project key.` };
  // Two triggers of one prefix would take each other's events: the ledger knows an event by its site and id.
  const sharers = projectsForPrefix(prefix).map(({ key }) => key).filter((key) => key !== projectKey);
  for (const trigger of sharers.length > 0 ? await listTriggers() : []) {
    if (trigger.target.kind !== 'jira' || !sharers.includes(trigger.target.projectKey)) continue;
    return {
      ok: false,
      error: `The Jira trigger "${trigger.name}" (${trigger.id}) already serves the prefix ${prefix.toUpperCase()}, for the project "${trigger.target.projectKey}". One trigger starts each ticket in its home project. Remove that trigger first to use "${projectKey}" instead.`,
    };
  }
  const startLabel = t.startLabel === undefined || t.startLabel === null ? JIRA_DEFAULT_START_LABEL : String(t.startLabel).trim();
  if (!JIRA_START_LABEL_PATTERN.test(startLabel)) return { ok: false, error: 'The start label must be one word of 1-64 characters.' };
  const allow = t.allow === undefined || t.allow === null ? ['me'] : t.allow;
  if (!Array.isArray(allow) || allow.length === 0 || allow.length > JIRA_ALLOW_MAX || !allow.every((value) => typeof value === 'string' && value.trim())) {
    return { ok: false, error: `Name 1-${JIRA_ALLOW_MAX} Jira users who may act (--allow).` };
  }

  let tracker: JiraUserLookup;
  try {
    const { createJiraTrackerForProject } = await import('../tracker/factory.js');
    tracker = createJiraTrackerForProject(projectKey, project);
  } catch (error) {
    return { ok: false, error: `Cannot use Jira for project "${projectKey}": ${errorText(error)}` };
  }
  let tokenOwner: JiraActor;
  try {
    tokenOwner = await Effect.runPromise(tracker.currentUser());
  } catch (error) {
    return { ok: false, error: `Jira did not answer for project "${projectKey}": ${errorText(error)}` };
  }

  const allowedActors: JiraActor[] = [];
  for (const value of allow as string[]) {
    const actor = await resolveJiraActor(value.trim(), tokenOwner, tracker);
    if (typeof actor === 'string') return { ok: false, error: actor };
    if (!allowedActors.some((known) => known.id === actor.id)) allowedActors.push({ id: actor.id, name: actor.name });
  }
  const target: JiraTriggerTarget = { kind: 'jira', projectKey, startLabel, allowedActors };
  return { ok: true, target, tokenOwnerAllowed: allowedActors.some((actor) => actor.id === tokenOwner.id) };
}

/**
 * Check a target against this machine's conversations and projects; store conversations by name. `verify` is how the trigger
 * checks its sender: only the signature of GitHub proves the people and branches a bot rule names.
 */
export async function resolveTriggerTarget(target: unknown, verify: unknown = 'none'): Promise<ResolvedTriggerTarget> {
  const t = (typeof target === 'object' && target !== null ? target : {}) as Record<string, unknown>;
  if (t.kind === 'conversation') {
    const ref = typeof t.conversation === 'string' ? t.conversation.trim() : '';
    const conversation = getConversationByName(ref) ?? (/^\d+$/.test(ref) ? getConversationById(Number(ref)) : null);
    if (!ref || !conversation) return { ok: false, error: `No conversation named or numbered "${ref}".` };
    return { ok: true, target: { kind: 'conversation', conversation: conversation.name }, tokenOwnerAllowed: false };
  }
  if (t.kind === 'project') {
    const projectKey = typeof t.projectKey === 'string' ? t.projectKey.trim() : '';
    if (!projectKey || !getProjectSync(projectKey)) return { ok: false, error: `No registered project "${projectKey}".` };
    return { ok: true, target: { ...(t as TriggerTarget & { kind: 'project' }), kind: 'project', projectKey }, tokenOwnerAllowed: false };
  }
  if (t.kind === 'jira') return resolveJiraTarget(t);
  if (t.kind === 'bot-rule') {
    const ruleId = typeof t.ruleId === 'string' ? t.ruleId.trim() : '';
    const { getManagedBotRule } = await import('../overdeck/managed-bot-automation-records.js');
    const rule = getManagedBotRule(ruleId);
    if (!rule || rule.state === 'removed') return { ok: false, error: `No bot rule with the id "${ruleId}".` };
    if (rule.trigger.kind !== 'event' || rule.trigger.source !== 'webhook') return { ok: false, error: `The rule "${rule.name}" does not wait for a webhook.` };
    if (verify !== 'github' && (rule.trigger.actors.length > 0 || rule.trigger.branches.length > 0)) {
      return { ok: false, error: `The rule "${rule.name}" names people or branches, and only the signature of GitHub proves them. Verify the trigger as github, or take them out of the rule.` };
    }
    return { ok: true, target: { kind: 'bot-rule', ruleId }, tokenOwnerAllowed: false };
  }
  return { ok: false, error: "Trigger target kind must be 'conversation', 'project', 'jira' or 'bot-rule'." };
}

/** One Jira automation rule, as the operator builds it in Jira (PAN-6508 section 7). */
export interface JiraAutomationRule {
  name: string;
  /** The Jira automation trigger to pick. */
  trigger: string;
  /** The condition to add after the trigger. */
  condition: string;
  /** The "Send web request" action: POST this URL with Content-Type application/json. */
  url: string;
  /** The web request body, as Custom data. */
  body: string;
}

/** The two rules that send a Jira trigger its deliveries: a start label, and `/overdeck` comments. */
export function jiraAutomationRules(target: Pick<JiraTriggerTarget, 'startLabel'>, url: string): JiraAutomationRule[] {
  return [
    {
      name: 'Overdeck: start',
      trigger: 'Field value changed (field: Labels)',
      condition: `Labels contains ${target.startLabel}`,
      url,
      body: '{"v":1,"event":"label","issue":"{{issue.key}}"}',
    },
    {
      name: 'Overdeck: comments',
      trigger: 'Work item commented',
      condition: '{{comment.body}} starts with /overdeck',
      url,
      body: '{"v":1,"event":"comment","issue":"{{issue.key}}","comment":"{{comment.id}}"}',
    },
  ];
}
