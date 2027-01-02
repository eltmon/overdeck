/**
 * The door of teams at the approval gate (PAN-7885): a start, a message and an answer of a teammate wait in "To approve" until the
 * owner of this Overdeck approves them. The routes check a request as before, and then ask `admitTeamRequest` instead of
 * acting. The operator's own requests never come here.
 *
 * The owner is not known by an id (the team list has no GitHub id), so nothing of a member passes by itself.
 *
 * At the yes the door asks again whether the member still has a credential and may act in the project. A stale team list
 * is no answer, so the entry waits again. What then runs, runs in the member's name, between an intent line and an
 * outcome line of the team audit. An answer goes through the claim door (`submitDecisionAnswer`), which writes these
 * lines itself and claims the task only then. Nobody can reach a member, so `tell` posts nothing: `/team` reads the records
 * (`teamMessagesOf`).
 *
 * The services that a start needs exist only in the server's layers: `routes/team-door-layer.ts` makes the live deps and
 * registers the door. Nothing here logs a text or a name.
 */
import { randomUUID } from 'node:crypto';

import { memberStartedBy } from '../../../lib/agents/provenance.js';
import { listForeignMessagesOfWriter } from '../../../lib/overdeck/foreign-message-records.js';
import { getProjectSync } from '../../../lib/projects.js';
import type { TeamAuditEntry } from '../../../lib/teams/team-audit.js';
import { memberMessageCaller, type MessageCaller } from '../message-caller.js';
import { authorizeWorkspace, type Principal, type TeamAccessDeps, type TeamResource } from '../team-access.js';
import { approvalGate, isPassed, WRITER_TEXT, type ApprovalGate, type ApprovedMessage, type GateDoor, type RunResult } from './approval-gate.js';
import { writerStatusOf, type WriterStatus } from './approval-writer-status.js';
import { approvedWriter, safeWriterName } from './approved-writer.js';

const SERVICE = 'team';
const DECIDED_SHOWN = 5;

export type TeamMember = Omit<Extract<Principal, { kind: 'member' }>, 'kind'>;

interface RequestOf<Kind extends string, AgentId> {
  readonly kind: Kind;
  readonly member: TeamMember;
  readonly projectKey: string;
  readonly issueId: string;
  readonly agentId: AgentId;
  readonly requestPath: string;
}

export interface TeamAnswer extends RequestOf<'answer', string> {
  readonly decisionId: string;
  /** As they were when the member answered. */
  readonly questions: ReadonlyArray<{ readonly question: string; readonly context?: string }>;
  /** One for each question. */
  readonly answers: readonly string[];
}

/** What the gate stores of a request, besides its text. Plain data, which survives a restart. */
export type TeamRequest = RequestOf<'start', null> | RequestOf<'message', string> | TeamAnswer;

export type TeamAdmission = { readonly waits: string } | { readonly refused: 'writer_limit' | 'list_full' };

/** One request of a member, as `/team` shows it. */
export interface TeamMessage {
  readonly id: string;
  readonly kind: TeamRequest['kind'];
  readonly issueId: string;
  readonly text: string;
  readonly state: WriterStatus['state'];
  readonly status: string;
}

export interface DoorAnswer { readonly status: number; readonly body: unknown }

export interface TeamDoorDeps {
  accessDeps(): TeamAccessDeps;
  liveMemberRecords(): ReadonlyArray<{ readonly memberUserId: string; readonly orgId: string }>;
  start(issueId: string, startedBy: string): Promise<DoorAnswer>;
  /** Refuses every composer command. */
  message(agentId: string, text: string, from: MessageCaller): Promise<DoorAnswer>;
  /** The claim door, in the member's name. `answeredBy` is how the agent reads who answered. */
  answer(request: TeamAnswer, answers: readonly string[], answeredBy: string): Promise<DoorAnswer>;
  appendTeamAudit(entry: TeamAuditEntry): Promise<void>;
}

/** The whole text of a start: no word of the member reaches the agent. */
export const startText = (issueId: string): string => `Start ${issueId}.`;

/** One answer is the text itself. Several need their questions beside them. */
export const answerText = ({ questions, answers }: Pick<TeamAnswer, 'questions' | 'answers'>): string =>
  answers.length === 1 ? answers[0] ?? '' : answers.map((answer, index) => `Q: ${questions[index]?.question ?? ''}\nA: ${answer}`).join('\n\n');

/** What the owner reads above the answer. */
export const questionsOf = ({ questions }: Pick<TeamAnswer, 'questions'>): string =>
  questions.map(({ question, context }) => (context ? `${question}\n${context}` : question)).join('\n\n');

/** An answer that came too late is taken and changes nothing. */
const NOT_USED: Readonly<Record<string, string>> = {
  'decision-closed': 'The question was already answered or withdrawn, so this answer was not used.',
  'owned-by-other': 'Somebody else owns this task now, so this answer was not used.',
};

const resourceOf = ({ projectKey, issueId, agentId }: TeamRequest): TeamResource =>
  agentId === null ? { kind: 'issue', projectKey, issueId } : { kind: 'agent', projectKey, agentId };

export function errorOf({ status, body }: DoorAnswer): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error !== '' ? error : `Overdeck answered with status ${status}.`;
}

/** Runs `act` between an intent line and an outcome line in the member's name. Without an intent line nothing runs. */
async function audited(request: TeamRequest, action: string, deps: TeamDoorDeps, act: () => Promise<DoorAnswer>): Promise<RunResult> {
  const { member, projectKey, issueId, agentId, requestPath } = request;
  const intent: TeamAuditEntry = {
    requestId: randomUUID(),
    actor: { kind: 'member', userId: member.userId, login: member.login },
    action, method: 'POST', path: requestPath, projectKey, issueId,
    ...(agentId === null ? {} : { agentId }),
    tokenId: member.tokenId,
    outcome: 'pending',
  };
  const append = (entry: TeamAuditEntry): Promise<boolean> => deps.appendTeamAudit(entry).then(() => true, () => {
    console.error(`[team-door] the team audit line of ${action} could not be written`);
    return false;
  });
  if (!(await append(intent))) return { ok: false, reason: 'The team audit log could not be written, so nothing was done. Try again.' };
  let answer: DoorAnswer;
  try {
    answer = await act();
  } catch (error) {
    await append({ ...intent, outcome: 'failed', status: 500 });
    throw error;
  }
  await append({ ...intent, outcome: answer.status < 400 ? 'allowed' : 'failed', status: answer.status });
  return answer.status < 400 ? { ok: true } : { ok: false, reason: errorOf(answer) };
}

/** After a press the agent gets exactly the text that the owner saw. After a countdown nobody may have read it. */
function textFor({ text, writer }: ApprovedMessage): string {
  return writer.automatic ? `This message is from a teammate: ${approvedWriter('overdeck.ai', writer)}.\n\n${text}` : text;
}

/** Stands before "answered the pending question". */
function answeredBy(login: string, writer: ApprovedMessage['writer']): string {
  return writer.automatic
    ? `Teammate ${approvedWriter('overdeck.ai', writer)},`
    : `Teammate ${safeWriterName(login) ?? writer.id}, approved by the owner of this Overdeck,`;
}

/** Gives the answers that the owner approved, to a question of any other person's door (PAN-7886 too). */
export async function giveApproved(
  asked: Pick<TeamAnswer, 'questions' | 'answers'>,
  text: string,
  give: (answers: readonly string[]) => Promise<DoorAnswer>,
): Promise<RunResult> {
  const several = asked.answers.length > 1;
  // One edited text cannot be split into its answers safely.
  if (several && text !== answerText(asked)) return { ok: false, reason: 'Several answers cannot be edited here. Approve them unchanged, or decline them.' };
  const answer = await give(several ? asked.answers : [text]);
  if (answer.status < 400) return { ok: true };
  const notUsed = NOT_USED[String((answer.body as { code?: unknown } | null)?.code)];
  return notUsed === undefined ? { ok: false, reason: errorOf(answer) } : { ok: true, nothingStarted: notUsed };
}

export function teamDoor(deps: TeamDoorDeps): GateDoor<TeamRequest> {
  return {
    name: SERVICE,
    account: ({ member }) => member.orgId,
    async tell() {
      // `/team` reads the record.
    },
    async allowed(request) {
      const { member } = request;
      if (!deps.liveMemberRecords().some(({ memberUserId, orgId }) => memberUserId === member.userId && orgId === member.orgId)) return false;
      const decision = authorizeWorkspace({ kind: 'member', ...member }, resourceOf(request), 'act', deps.accessDeps());
      // `false` ends an entry for good, so it is no answer while the team list is stale.
      if (!decision.ok && decision.status === 503) throw new Error('the team list is stale');
      return decision.ok;
    },
    // As `run` and `giveApproved` refuse an edit.
    fixedText: (request) => request.kind === 'start' || (request.kind === 'answer' && request.answers.length > 1),
    async current() {
      return 'same';
    },
    async run(request, as): Promise<RunResult> {
      const { member, issueId } = request;
      switch (request.kind) {
        case 'start':
          if (as.text !== startText(issueId)) return { ok: false, reason: 'A start carries no words to the agent. Approve it unchanged, or decline it.' };
          return audited(request, 'team.start', deps, () => deps.start(issueId, memberStartedBy(member.userId)));
        case 'message':
          if (as.text.trim().startsWith('/')) return { ok: false, reason: 'A message of a teammate cannot start with /.' };
          return audited(request, 'team.message', deps, () => deps.message(request.agentId, textFor(as), memberMessageCaller(member.login)));
        case 'answer':
          if (as.text.trim().startsWith('/')) return { ok: false, reason: 'An answer of a teammate cannot start with /.' };
          return giveApproved(request, as.text, (answers) => deps.answer(request, answers, answeredBy(member.login, as.writer)));
      }
    },
  };
}

/** Keeps a request of a member for the owner. It was checked already, and nothing has happened yet. */
export async function admitTeamRequest(request: TeamRequest, text: string, ownerName: string | null, gate: Pick<ApprovalGate, 'admit'> = approvalGate): Promise<TeamAdmission> {
  const { kind, member, projectKey, issueId, agentId } = request;
  const admission = await gate.admit({
    door: SERVICE,
    eventKey: `team:${randomUUID()}`,
    payload: request,
    writer: { id: member.userId, name: member.login },
    owner: { id: null, name: ownerName },
    read: async () => {
      const project = getProjectSync(projectKey)?.name ?? projectKey;
      return {
        target: { issueId, conversation: null, projectKey, projects: [] },
        place: { key: projectKey, label: `${project} · ${issueId}` },
        threadKey: [kind, projectKey, request.kind === 'answer' ? request.decisionId : agentId ?? issueId].join(':'),
        text,
        ...(request.kind === 'answer' ? { context: async () => ({ quoted: questionsOf(request), quotedWriter: request.agentId }) } : {}),
      };
    },
  });
  if (isPassed(admission)) throw new Error('a request of a teammate never passes by itself');
  if ('waits' in admission) return admission;
  if (admission.refused === 'disconnected') throw new Error('the gate refused a request of a teammate without a reason');
  return { refused: admission.refused };
}

/** What a route answers: 202 while the request waits, 429 when too many do. */
export function teamAdmissionAnswer(admission: TeamAdmission, ownerName: string | null): { status: number; body: Record<string, unknown> } {
  const owner = ownerName ?? 'the owner';
  if ('waits' in admission) return { status: 202, body: { waiting: true, id: admission.waits, message: WRITER_TEXT.waits(owner) } };
  const error = admission.refused === 'writer_limit' ? WRITER_TEXT.tooMany(owner) : WRITER_TEXT.listFull(owner);
  return { status: 429, body: { error, code: admission.refused } };
}

/** What this member asked for in this project: all that waits, oldest first, then the last ones that ended. */
export function teamMessagesOf({ userId, orgId }: Pick<TeamMember, 'userId' | 'orgId'>, projectKey: string): TeamMessage[] {
  const own = listForeignMessagesOfWriter(SERVICE, userId)
    .map((record) => ({ record, request: record.payload as TeamRequest }))
    .filter(({ request }) => request.member?.orgId === orgId && request.projectKey === projectKey);
  const live = own.filter(({ record }) => record.endedAtMs === null);
  const ended = own.filter(({ record }) => record.endedAtMs !== null)
    .sort((a, b) => (b.record.endedAtMs ?? 0) - (a.record.endedAtMs ?? 0))
    .slice(0, DECIDED_SHOWN);
  return [...live, ...ended].map(({ record, request }) => {
    const { state, text } = writerStatusOf(record);
    return { id: record.id, kind: request.kind, issueId: request.issueId, text: record.text, state, status: text };
  });
}
