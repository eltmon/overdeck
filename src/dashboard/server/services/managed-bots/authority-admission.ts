/**
 * PAN-8187 WI-1: who asks a managed bot for work, and what they may do.
 *
 * Every door asks here: the dashboard, the CLI, a teammate, a connected bot, a linked computer and a
 * chat message. The caller comes from the credential of the request or from the stored message, never
 * from a field, a name or a quote in it. An unknown caller gets nothing and leaves no job.
 *
 * Six rights are decided separately: view, request, reply, stop, administer, approve.
 * - The operator in person (browser session, paired device, paired phone) has what the scopes of that
 *   sign-in allow. Only such a sign-in can administer or approve.
 * - The CLI's internal token can ask, view, reply and stop as the operator. Every agent that is not
 *   isolated can read that token, so it proves no person and cannot grant or approve.
 * - Everybody else has what a grant of the operator gives, at most view, request, reply and stop.
 *   An agent and a plain access token cannot be given a grant.
 *
 * A session that runs a job of a bot, and every agent below it, acts for that job whatever its own
 * credential could do: what it files is a child of the job, for the same person, with at most the rights
 * of the job (`managedBotJobAccess`).
 *
 * A job made from a chat message starts only after the owner let the message through in To approve
 * (`approval-gate.ts`), as every other work from a chat does.
 *
 * Refusals are fixed texts. They do not say whether a bot, a project or a job exists.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  MANAGED_BOT_GRANT_MAX_HOURS,
  MANAGED_BOT_GRANTEE_KINDS,
  MANAGED_BOT_JOB_RIGHTS,
  MANAGED_BOT_REQUEST_MAX,
  type ManagedBotAuthorityOverview,
  type ManagedBotEffect,
  type ManagedBotGranteeKind,
  type ManagedBotJobRight,
  type ManagedBotJobView,
  type ManagedBotPrincipal,
  type ManagedBotRight,
  type ManagedBotWaitingEffect,
} from '@overdeck/contracts';

import { type AccessTokenScope, scopeSatisfies } from '../../../../lib/access-tokens.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { type ServedCallerRecord, servedPrincipal } from '../../../../lib/fleet/serve-publish.js';
import {
  getManagedBotJob,
  insertManagedBotGrant,
  insertManagedBotJob,
  listLiveManagedBotGrants,
  listManagedBotReceipts,
  liveManagedBotGrant,
  managedBotJobAccess,
  managedBotJobChain,
  type ManagedBotJobBlock,
  type ManagedBotJobRecord,
  noteManagedBotDenial,
  revokeManagedBotGrant,
  stopManagedBotJobs,
} from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { managedBotAutomationLimit } from '../../../../lib/overdeck/managed-bot-automation-records.js';
import { MANAGED_BOT_TOOL_CALL, managedBotToolOfGrant } from '../../../../lib/overdeck/managed-bot-ability-records.js';
import { listManagedBotNotes, listWaitingManagedBotEffects } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import { managedBotChatOfJob } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { type WriteRequest, writePrincipal } from '../../../../lib/fleet/owner-route.js';
import { getManagedBot, listManagedBots } from '../../../../lib/overdeck/managed-bot-records.js';
import { managedBotJobOfSession } from '../../../../lib/overdeck/managed-bot-runner.js';
import { isPersonCredential } from '../../person-credential.js';
import { credentialScopes, type DashboardCredential } from '../../routes/dashboard-auth.js';
import { approvalGate } from '../approval-gate.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import type { ManagedBotRouteSender } from './routes-port.js';

/** Where a request came in. A new door adds a member here and gets the same decision. */
export type ManagedBotIngress =
  | { readonly via: 'credential'; readonly credential: DashboardCredential | null }
  /** An entry of To approve, by its id. */
  | { readonly via: 'message'; readonly messageId: string }
  /** A caller of a bot that is published over A2A, as its credential named it (PAN-8206). */
  | { readonly via: 'a2a'; readonly caller: Pick<ServedCallerRecord, 'id' | 'label'> }
  /** A request for a change at a vendor, for the bot that owns the account (PAN-8213). Who asked was read from their credential before. */
  | { readonly via: 'write'; readonly request: Pick<WriteRequest, 'id' | 'requester'> }
  /** Somebody who wrote to a bot in a connected chat or tracker, as the verified event of the provider named them (PAN-8194). */
  | { readonly via: 'route'; readonly sender: ManagedBotRouteSender };

/** Who somebody in a chat or a tracker is to a bot. The same person id in another workspace is somebody else. */
export const managedBotRoutePersonId = ({ provider, installationId, id }: Pick<ManagedBotRouteSender, 'provider' | 'installationId' | 'id'>): string => `${provider}/${installationId}/${id}`;

export interface ManagedBotCaller {
  readonly principal: ManagedBotPrincipal;
  readonly installation: string;
  readonly source: string;
  /** The rights of the operator's own sign-in; null when a grant or the job above decides. */
  readonly own: readonly ManagedBotRight[] | null;
  /** The job this caller runs, itself or as an agent below it. */
  readonly parentJobId: string | null;
}

export interface ManagedBotAdmissionDeps {
  now: () => number;
  selfId: () => Promise<string>;
  /** The job the session `kind:id` runs, or an agent above it. */
  jobOfSession: (kind: 'agent' | 'conversation', id: string) => string | null;
  messageOrigin: (id: string) => { door: string; account: string; writer: { id: string; name: string | null } } | null;
}

export interface ManagedBotAdmission {
  /** Who this is, or null for a caller Overdeck does not know. */
  identify(ingress: ManagedBotIngress): Promise<ManagedBotCaller | null>;
  /** What the caller may do at the bot now. */
  rightsAt(caller: ManagedBotCaller, botId: string): readonly ManagedBotRight[];
  /** Why the session of a bot may not ask another bot now; null when it may. Nobody else is refused here. */
  mayAskOn(caller: ManagedBotCaller): ManagedBotAnswer | null;
  request(ingress: ManagedBotIngress, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  job(credential: DashboardCredential | null, jobId: string): Promise<ManagedBotAnswer>;
  stop(credential: DashboardCredential | null, jobId: string): Promise<ManagedBotAnswer>;
  grant(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Takes a grant away. Its open jobs, and what they asked other bots for, stop in the same step. */
  revoke(credential: DashboardCredential | null, grantId: string): Promise<ManagedBotAnswer>;
  overview(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
}

const RECEIPTS_SHOWN = 50;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const PRINCIPAL_ID_MAX = 400;
const LABEL_MAX = 120;

const SCOPE_OF: Record<ManagedBotRight, AccessTokenScope> = {
  view: 'read:state', request: 'tell', reply: 'tell', stop: 'operate', administer: 'admin', approve: 'approve',
};
const ALL_RIGHTS = Object.keys(SCOPE_OF) as ManagedBotRight[];

const answer = (status: number, code: string, error: string): ManagedBotAnswer => ({ status, body: { error, code } });
const UNKNOWN_SOURCE = answer(403, 'unknown-source', 'Overdeck does not know who asks, so nothing started.');
const NOT_ALLOWED = answer(403, 'not-allowed', 'You may not do this. Ask the person who runs this Overdeck.');
const OPERATOR_IN_PERSON = answer(403, 'operator-in-person', 'Only the operator can do this, from their own sign-in.');
/** Why the work for an outside caller ends at reading and answering. The bot reads it and can repeat it to the caller. */
export const OUTSIDE_CALLER = 'You work for a caller from outside this Overdeck, so you can only read and answer. Nobody is asked about this step. Tell the caller that only the person who runs you can do it, in their own chat with you.';
const IN_A_RULE = answer(403, 'not-in-rule', 'You work on a rule now, so you cannot ask another bot. Say in your answer what is left.');
const UNKNOWN_JOB = answer(404, 'unknown-job', 'There is no such job.');
const badRequest = (error: string): ManagedBotAnswer => answer(400, 'invalid-request', error);

/** What a requester reads. None of these says more than that person knew before. */
function blocked(code: ManagedBotJobBlock): ManagedBotAnswer {
  switch (code) {
    case 'access-revoked': return NOT_ALLOWED;
    case 'project-not-allowed': return answer(403, 'project-not-allowed', 'The bot may not work on this project for you.');
    case 'too-deep': return answer(409, 'too-deep', 'Too many bots asked each other for this. Ask the bot directly.');
    case 'job-stopped': case 'job-ended': case 'job-started': case 'session-used': case 'unknown-job': case 'message-not-approved':
      return answer(409, code, 'The work behind this request has ended or may not start yet.');
    case 'bot-unavailable': return answer(409, 'bot-unavailable', 'The bot takes no work now.');
  }
}

/** The refusals the broker shares (`authority-effects.ts`). */
export const managedBotRefusals = {
  notAllowed: NOT_ALLOWED,
  operatorInPerson: OPERATOR_IN_PERSON,
  /** For the session of a bot that works for a caller from outside (PAN-8206). */
  outsideCaller: answer(403, 'outside-caller', OUTSIDE_CALLER),
  operationReused: answer(409, 'operation-reused', 'This operation id was used for another request.'),
  badRequest,
  blocked,
};

export function objectWith(body: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  // Not dropped silently: whoever sends `requester` or `rights` must learn that it counts for nothing.
  return Object.keys(body).every((key) => fields.includes(key)) ? body as Record<string, unknown> : null;
}

export function managedBotJobView(job: ManagedBotJobRecord): ManagedBotJobView {
  return { id: job.jobId, botId: job.botId, status: job.status, projectKey: job.projectKey, text: job.text, createdAt: new Date(job.createdAtMs).toISOString(), thread: listManagedBotNotes(job.jobId) };
}

export function admissionManagedBotAuthority(deps: ManagedBotAdmissionDeps = defaultManagedBotAdmissionDeps()): ManagedBotAdmission {
  async function callerOfCredential(credential: DashboardCredential): Promise<ManagedBotCaller | null> {
    const here = await deps.selfId();
    const from = (kind: ManagedBotPrincipal['kind'], id: string, label: string, source: string, installation = here): ManagedBotCaller =>
      ({ principal: { kind, id, label }, installation, source, own: null, parentJobId: null });
    if (credential.kind === 'internal-token' || isPersonCredential(credential)) {
      const scopes = credentialScopes(credential);
      const inPerson = isPersonCredential(credential);
      return {
        ...from('operator', here, 'You', inPerson ? 'dashboard' : 'cli'),
        own: ALL_RIGHTS.filter((right) => scopeSatisfies(scopes, SCOPE_OF[right]) && (inPerson || (right !== 'administer' && right !== 'approve'))),
      };
    }
    switch (credential.kind) {
      case 'member': return from('member', `${credential.orgId}/${credential.userId}`, credential.login, 'team', credential.orgId);
      case 'connector': return from('bot', credential.clientId, 'A connected bot', 'connector');
      case 'machine': {
        // An agent on the other computer is not that computer's operator, and a grant for the computer does not cover it.
        const agent = credential.actor === 'operator' ? null : credential.actor.agentId;
        return from('machine', agent === null ? credential.environmentId : `${credential.environmentId}/${agent}`, 'A linked computer', 'link', credential.environmentId);
      }
      case 'token': {
        if (credential.agentId && credential.agentKind) {
          const parentJobId = deps.jobOfSession(credential.agentKind, credential.agentId);
          const job = parentJobId === null ? null : getManagedBotJob(parentJobId);
          return job
            ? { principal: job.principal, installation: job.installation, source: 'bot', own: null, parentJobId: job.jobId }
            : from('agent', `${credential.agentKind}:${credential.agentId}`, credential.agentId, 'agent');
        }
        return credential.oauthClientId ? from('bot', credential.oauthClientId, 'A connected bot', 'mcp') : from('token', credential.tokenId, 'An access token', 'token');
      }
      default: return null;
    }
  }

  async function identify(ingress: ManagedBotIngress): Promise<ManagedBotCaller | null> {
    if (ingress.via === 'credential') return ingress.credential === null ? null : callerOfCredential(ingress.credential);
    if (ingress.via === 'a2a') return { principal: servedPrincipal(ingress.caller), installation: ingress.caller.id, source: 'a2a', own: null, parentJobId: null };
    if (ingress.via === 'write') return { principal: writePrincipal(ingress.request), installation: await deps.selfId(), source: 'write', own: null, parentJobId: null };
    if (ingress.via === 'route') {
      const { sender } = ingress;
      return { principal: { kind: 'chat', id: managedBotRoutePersonId(sender), label: (sender.label.trim() || sender.id).slice(0, LABEL_MAX) }, installation: sender.installationId, source: sender.provider, own: null, parentJobId: null };
    }
    const origin = deps.messageOrigin(ingress.messageId);
    if (origin === null) return null;
    return {
      principal: { kind: 'chat', id: `${origin.door}/${origin.account}/${origin.writer.id}`, label: (origin.writer.name ?? origin.writer.id).slice(0, LABEL_MAX) },
      installation: origin.account, source: origin.door, own: null, parentJobId: null,
    };
  }

  function rightsAt(caller: ManagedBotCaller, botId: string): readonly ManagedBotRight[] {
    if (caller.own !== null) return caller.own;
    // The operator's own bot may ask any other bot of the operator; the job above it still limits what it gets.
    if (caller.principal.kind === 'operator') return MANAGED_BOT_JOB_RIGHTS;
    return liveManagedBotGrant(botId, caller.principal, deps.now())?.rights ?? [];
  }

  /** The session of a bot that the launch has not put behind its boundary. */
  const unconfirmed = (caller: ManagedBotCaller): boolean => caller.parentJobId !== null && getManagedBotJob(caller.parentJobId)?.mode !== 'brokered';

  function mayAskOn(caller: ManagedBotCaller): ManagedBotAnswer | null {
    if (caller.parentJobId === null) return null;
    if (unconfirmed(caller)) return NOT_ALLOWED;
    if (caller.principal.kind === 'a2a') return managedBotRefusals.outsideCaller;
    // The operator confirmed one bot with a few steps (PAN-8192), so its work is not handed to another one.
    return managedBotAutomationLimit(caller.parentJobId) === null ? null : IN_A_RULE;
  }

  /** The job, when it is the caller's to see or to stop. A caller that runs a job reaches that job and what it filed. */
  function ownJob(caller: ManagedBotCaller, jobId: string, right: 'view' | 'stop'): ManagedBotJobRecord | null {
    const job = getManagedBotJob(jobId);
    if (!job) return null;
    // A bot can always read the job it works on; that is all it can do before its boundary is confirmed.
    if (caller.parentJobId === jobId && right === 'view') return managedBotJobAccess(jobId, deps.now()).ok ? job : null;
    if (unconfirmed(caller)) return null;
    if (!rightsAt(caller, job.botId).includes(right)) return null;
    if (caller.own !== null) return job;
    if (caller.parentJobId === null) return job.principal.kind === caller.principal.kind && job.principal.id === caller.principal.id ? job : null;
    for (let at: ManagedBotJobRecord | null = job; at !== null; at = at.parentJobId === null ? null : getManagedBotJob(at.parentJobId)) {
      if (at.jobId === caller.parentJobId) return job;
    }
    return null;
  }

  function toolOf({ action, resource }: ManagedBotEffect): ManagedBotWaitingEffect['tool'] {
    const tool = action === MANAGED_BOT_TOOL_CALL ? managedBotToolOfGrant(resource) : null;
    return tool && { vendor: tool.vendor, operation: tool.operation, account: tool.accountId };
  }

  function waitingView(effect: ManagedBotEffect): ManagedBotWaitingEffect[] {
    const chain = managedBotJobChain(effect.jobId);
    const [root] = chain;
    const own = chain.at(-1);
    if (!root || !own) return [];
    return [{
      effect, principal: root.principal, source: root.source, projectKey: own.projectKey,
      hostLabel: getManagedBot(effect.botId)?.hostLabel ?? effect.hostId,
      chain: chain.map(({ jobId, botId }) => ({ jobId, botId, botName: getManagedBot(botId)?.name ?? botId })),
      tool: toolOf(effect), chatId: managedBotChatOfJob(root.jobId)?.id ?? null,
      grant: root.principal.kind === 'operator' ? null : liveManagedBotGrant(root.botId, root.principal, deps.now()),
    }];
  }

  const inPerson = async (credential: DashboardCredential | null, right: 'administer' | 'approve'): Promise<boolean> =>
    credential !== null && (await callerOfCredential(credential))?.own?.includes(right) === true;

  return {
    identify,
    rightsAt,
    mayAskOn,

    async request(ingress, botId, body) {
      const caller = await identify(ingress);
      if (caller === null) return UNKNOWN_SOURCE;
      const refusal = mayAskOn(caller);
      if (refusal) return refusal;
      const bot = getManagedBot(botId);
      if (!rightsAt(caller, botId).includes('request')) {
        if (bot) noteManagedBotDenial(botId, caller.principal, 'no-grant', deps.now());
        return NOT_ALLOWED;
      }
      if (!bot) return answer(404, 'unknown-bot', 'There is no such bot.');
      const fromMessage = ingress.via === 'message';
      const input = objectWith(body, fromMessage ? ['project'] : ['text', 'project', 'operationId']);
      if (input === null) return badRequest(fromMessage ? 'a request from a message has only: project' : 'a request has only these fields: text, project, operationId');
      const { text = '', project = null, operationId = fromMessage ? ingress.messageId : undefined } = input;
      if (typeof text !== 'string' || text.length > MANAGED_BOT_REQUEST_MAX || (!fromMessage && text.trim() === '')) {
        return badRequest(`text must be 1 to ${MANAGED_BOT_REQUEST_MAX} characters`);
      }
      if (project !== null && (typeof project !== 'string' || project === '')) return badRequest('project must be a project key');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');

      const { principal, installation, source, parentJobId } = caller;
      const outcome = insertManagedBotJob({
        jobId: `mbj_${randomBytes(16).toString('hex')}`,
        parentJobId, principal, installation, source, botId, hostId: bot.hostId, projectKey: project, text,
        messageId: fromMessage ? ingress.messageId : null,
        createdAtMs: deps.now(),
      }, {
        id: operationId,
        fingerprint: createHash('sha256').update(JSON.stringify([principal.kind, principal.id, parentJobId, project, text])).digest('hex'),
      }, deps.now());
      switch (outcome.kind) {
        case 'filed': return { status: outcome.replayed ? 200 : 201, body: { job: managedBotJobView(outcome.job), replayed: outcome.replayed } };
        case 'operation-reused': return managedBotRefusals.operationReused;
        case 'too-many-jobs': return answer(429, 'too-many-jobs', 'You have too many open jobs at this bot. Wait until one has ended, or stop one.');
        case 'refused':
          noteManagedBotDenial(botId, principal, outcome.code, deps.now());
          return blocked(outcome.code);
      }
    },

    async job(credential, jobId) {
      const caller = await identify({ via: 'credential', credential });
      const job = caller && ownJob(caller, jobId, 'view');
      return job ? { status: 200, body: { job: managedBotJobView(job) } } : UNKNOWN_JOB;
    },

    async stop(credential, jobId) {
      const caller = await identify({ via: 'credential', credential });
      const job = caller && ownJob(caller, jobId, 'stop');
      if (!job) return UNKNOWN_JOB;
      stopManagedBotJobs([jobId], 'stopped-on-request', deps.now());
      return { status: 200, body: { job: managedBotJobView(getManagedBotJob(jobId)!) } };
    },

    async grant(credential, botId, body) {
      if (!await inPerson(credential, 'administer')) return OPERATOR_IN_PERSON;
      const bot = getManagedBot(botId);
      if (!bot) return answer(404, 'unknown-bot', 'There is no such bot.');
      const input = objectWith(body, ['principal', 'rights', 'projects', 'expiresInHours']);
      const who = objectWith(input?.['principal'], ['kind', 'id', 'label']);
      if (!input || !who) return badRequest('a grant has only these fields: principal { kind, id, label }, rights, projects, expiresInHours');
      const { kind, id, label = id } = who;
      if (!(MANAGED_BOT_GRANTEE_KINDS as readonly unknown[]).includes(kind)) return badRequest(`a grant is for one of: ${MANAGED_BOT_GRANTEE_KINDS.join(', ')}`);
      if (typeof id !== 'string' || id === '' || id.length > PRINCIPAL_ID_MAX) return badRequest('principal.id must name one person, bot or computer');
      if (typeof label !== 'string' || label.trim() === '') return badRequest('principal.label must be a name');
      const { rights, projects = null, expiresInHours = null } = input;
      if (!Array.isArray(rights) || !rights.includes('request') || !rights.every((right) => (MANAGED_BOT_JOB_RIGHTS as readonly unknown[]).includes(right))) {
        return badRequest(`rights must include request and hold only: ${MANAGED_BOT_JOB_RIGHTS.join(', ')}. Approving stays with you`);
      }
      if (projects !== null && (!Array.isArray(projects) || !projects.every((key) => bot.projects.includes(key as string)))) {
        return badRequest('projects must be projects the bot may work in');
      }
      if (expiresInHours !== null && (typeof expiresInHours !== 'number' || !Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > MANAGED_BOT_GRANT_MAX_HOURS)) {
        return badRequest(`expiresInHours must be a whole number from 1 to ${MANAGED_BOT_GRANT_MAX_HOURS}`);
      }
      const nowMs = deps.now();
      const principal: ManagedBotPrincipal = { kind: kind as ManagedBotGranteeKind, id, label: label.trim().slice(0, LABEL_MAX) };
      const added = insertManagedBotGrant({
        id: `mbg_${randomBytes(16).toString('hex')}`, botId, principal,
        rights: MANAGED_BOT_JOB_RIGHTS.filter((right) => (rights as ManagedBotJobRight[]).includes(right)),
        projects: projects === null ? null : [...new Set(projects as string[])].sort(),
      }, expiresInHours === null ? null : nowMs + expiresInHours * 3_600_000, nowMs);
      return added
        ? { status: 201, body: { grant: liveManagedBotGrant(botId, principal, nowMs) } }
        : answer(409, 'grant-exists', 'They have access already. Take it away first to change it.');
    },

    async revoke(credential, grantId) {
      if (!await inPerson(credential, 'approve')) return OPERATOR_IN_PERSON;
      const revoked = revokeManagedBotGrant(grantId, deps.now());
      if (!revoked) return answer(404, 'unknown-grant', 'This access was taken away before, or never given.');
      return { status: 200, body: { grant: revoked.grant, stoppedJobs: revoked.stoppedJobs } };
    },

    async overview(credential) {
      if (!await inPerson(credential, 'approve')) return OPERATOR_IN_PERSON;
      const body: ManagedBotAuthorityOverview = {
        bots: listManagedBots().map(({ id, name, status, projects }) => ({ id, name, status, projects })),
        waiting: listWaitingManagedBotEffects(deps.now()).flatMap(waitingView),
        grants: listLiveManagedBotGrants(deps.now()),
        receipts: listManagedBotReceipts(RECEIPTS_SHOWN),
        mayAdminister: await inPerson(credential, 'administer'),
      };
      return { status: 200, body };
    },
  };
}

export function defaultManagedBotAdmissionDeps(): ManagedBotAdmissionDeps {
  return {
    now: () => Date.now(),
    selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
    jobOfSession: managedBotJobOfSession,
    messageOrigin: (id) => approvalGate.originOf(id),
  };
}
