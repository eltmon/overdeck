/**
 * PAN-8192 WI-2: starts the rules of the managed bots that wait for an event. See docs/managed-bots/automation.md.
 *
 * - Who sent an event is verified where it comes in, before this module hears of it: the signature of GitHub and its replay check
 *   in `routes/webhooks.ts`, the secret address, the signature, the size and the replay check of a webhook in `lib/triggers`, and
 *   the approval gate for a chat (`chat-delegation.ts`). Overdeck reads mail and calendars itself (PAN-8197), and an event of an app
 *   has the signature of Composio. Only the rules of the bot with that account hear of them.
 * - A rule hears an event only when the source, the event, the person, the project and the branch are the ones the operator
 *   confirmed. Nothing of the event can widen that, and nobody is told that a rule passed one over.
 * - The event starts the saved job and no other. What it says is redacted, cut, and given to the bot as quoted data.
 * - A run is stored before the sender gets an answer. One event makes one run of a rule: its key is unique in the records, over
 *   every version of the rule. `automation-runs.ts` takes it from there, and looks at the rule and the access again.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { ManagedBotRuleEventTrigger, ManagedBotRuleSubject } from '@overdeck/contracts';

import { addManagedBotEventRun, getManagedBotRule, listManagedBotEventRules, type ManagedBotRuleRecord } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { ticketsNameOf } from '../../../../lib/projects/issues-repo.js';
import { getProjectSync } from '../../../../lib/projects.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { sanitizeTriggerBody } from '../../../../lib/triggers/envelope.js';
import type { ManagedBotIncomingEvent, ManagedBotRuleEvents, ManagedBotWebhookEvent } from './automation-event-port.js';
import { gitHubRuleEvent, gitHubSender } from './automation-github-events.js';
import { defaultManagedBotItemsDeps } from './items-commitments.js';

export interface ManagedBotEventsDeps {
  now: () => number;
  /** Whether the repository has the code, or the tickets, of this project. */
  isRepositoryOf: (repository: string, part: 'code' | 'tickets', projectKey: string) => Promise<boolean>;
  /** A run waits (`automation-runs.ts`). */
  wake: () => void;
}

/** What a bot reads of an event. */
export const MANAGED_BOT_EVENT_TEXT_MAX = 8_000;
/** Read before the cut, so that no half of a credential is left at its end. */
const READ_MAX = 32_000;
const NAME_MAX = 200;

const sameName = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

export function managedBotEventText(text: string): string {
  const clean = redactSensitiveText(sanitizeTriggerBody(text.slice(0, READ_MAX)));
  return text.length > READ_MAX || clean.length > MANAGED_BOT_EVENT_TEXT_MAX ? `${clean.slice(0, MANAGED_BOT_EVENT_TEXT_MAX)}\n[The rest is not shown.]` : clean;
}

/** One line without control characters: a name from outside stands beside words of Overdeck. */
const line = (value: string | null): string | null => (value === null ? null : redactSensitiveText(sanitizeTriggerBody(value).replace(/[\t\n\u2028\u2029]/g, ' ').slice(0, NAME_MAX)));

/** Whether the filters of the rule let this event in, apart from its place. */
function isWanted(trigger: ManagedBotRuleEventTrigger, { event, actor, branch }: ManagedBotRuleSubject): boolean {
  if (!trigger.events.includes(event)) return false;
  if (trigger.actors.length > 0 && (actor === null || !trigger.actors.some((name) => sameName(name, actor)))) return false;
  return trigger.branches.length === 0 || (branch !== null && trigger.branches.some((name) => (name.endsWith('*') ? branch.startsWith(name.slice(0, -1)) : branch === name)));
}

export function eventsManagedBotAutomation(deps: ManagedBotEventsDeps): ManagedBotRuleEvents {
  async function isInProject(place: ManagedBotIncomingEvent['place'], projectKey: string | null): Promise<boolean> {
    if (projectKey === null) return false;
    return 'projectKey' in place ? place.projectKey === projectKey : deps.isRepositoryOf(place.repository, place.part, projectKey);
  }

  function store(rule: ManagedBotRuleRecord, key: string, subject: ManagedBotRuleSubject, text: string): ReturnType<typeof addManagedBotEventRun> {
    const nowMs = deps.now();
    return addManagedBotEventRun(rule, {
      id: `mbrun_${randomBytes(16).toString('hex')}`, occurrence: `event:${createHash('sha256').update(key).digest('hex')}`, cause: 'event', dueAtMs: nowMs,
      event: { subject: { ...subject, actor: line(subject.actor), ref: line(subject.ref), branch: line(subject.branch) }, text: managedBotEventText(text) },
    }, nowMs);
  }

  async function receive({ source, key, subject, place, text }: ManagedBotIncomingEvent): Promise<{ runs: number }> {
    let runs = 0;
    for (const rule of listManagedBotEventRules(source)) {
      const isOfBot = !('botId' in place) || place.botId === undefined || place.botId === rule.botId;
      const isFor = isOfBot && rule.trigger.kind === 'event' && isWanted(rule.trigger, subject) && await isInProject(place, rule.projectKey);
      if (isFor && store(rule, `${source}\0${key}`, subject, text) === 'stored') runs++;
    }
    if (runs > 0) deps.wake();
    return { runs };
  }

  async function receiveWebhook(ruleId: string, { signature, eventType, rawBody }: ManagedBotWebhookEvent): Promise<{ status: number; body: Record<string, unknown> }> {
    const IGNORED = { status: 200, body: { outcome: 'ignored' } };
    const rule = getManagedBotRule(ruleId);
    if (!rule || rule.state === 'removed') return { status: 410, body: { error: 'target gone' } };
    const { trigger } = rule;
    const isListening = trigger.kind === 'event' && trigger.source === 'webhook' && rule.state === 'enabled' && rule.approvedVersion === rule.version;
    // GitHub sends a ping when the webhook is made.
    if (!isListening || (signature === 'github' && eventType === 'ping')) return IGNORED;

    const sent = rawBody.toString('utf8');
    // The webhook form of GitHub offers both ways to send the body.
    const text = signature === 'github' && sent.startsWith('payload=') ? new URLSearchParams(sent).get('payload')! : sent;
    let payload: unknown = null;
    // Only a signature of GitHub makes its names true.
    if (signature === 'github') {
      try {
        payload = JSON.parse(text);
      } catch {
        return { status: 400, body: { error: 'the event is not JSON' } };
      }
    }
    const { repository, actor } = gitHubSender(payload);
    const known = eventType === null || payload === null ? null : gitHubRuleEvent(eventType, payload);
    const place = known && 'repository' in known.place ? known.place : repository === null ? null : { repository, part: 'code' as const };
    const subject: ManagedBotRuleSubject = { ...(known?.subject ?? { actor, ref: repository, branch: null, head: null, url: null }), event: 'webhook.received' };
    if (!isWanted(trigger, subject) || (place !== null && !await isInProject(place, rule.projectKey))) return IGNORED;
    // A webhook of GitHub that tells the same thing again can have another body. Any other event is what its body says.
    const outcome = store(rule, `webhook\0${known?.key ?? createHash('sha256').update(rawBody).digest('hex')}`, subject, [eventType && `Type: ${line(eventType)}`, text].filter(Boolean).join('\n\n'));
    if (outcome !== 'stored') return outcome === 'duplicate' ? { status: 200, body: { duplicate: true } } : IGNORED;
    deps.wake();
    return { status: 202, body: { outcome: 'accepted' } };
  }

  return {
    receive,
    async receiveGitHub(eventType, payload) {
      const event = gitHubRuleEvent(eventType, payload);
      if (event) await receive(event);
    },
    receiveWebhook,
  };
}

export function defaultManagedBotEventsDeps(wake: () => void): ManagedBotEventsDeps {
  const { repositoriesOf } = defaultManagedBotItemsDeps().sources;
  return {
    now: () => Date.now(),
    async isRepositoryOf(repository, part, projectKey) {
      if (part === 'code') return (await repositoriesOf(projectKey)).some((known) => known.forge === 'github' && sameName(known.repository, repository));
      const project = getProjectSync(projectKey);
      const tickets = project && ticketsNameOf(project);
      return tickets !== null && tickets !== undefined && sameName(tickets, repository);
    },
    wake,
  };
}
