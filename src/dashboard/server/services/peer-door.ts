/**
 * The doors of linked machines and connected apps of somebody else at the approval gate (PAN-7886). The request gate never
 * passes such a request to its route (`foreign-peer-fence.ts`): it hands it to `handle`, which checks it and keeps it in
 * "To approve". The owner's own machines and apps never come here.
 *
 * The entry holds the request as plain data, with the id of the credential and never its key. At the yes the door looks the
 * credential up again, so a peer that lost its access starts nothing. Then it calls the handler that the route calls, in
 * the name of the peer.
 *
 * The owner is not known by an id here, so nothing of a peer passes by itself. Nobody can reach a peer, so `tell` posts
 * nothing: it read in the answer to its request that it waits.
 *
 * A message that answers an open question is an answer, and it takes the way of one (PAN-8545). An answer tool composes it on
 * the other computer, which the owner cannot trust, so it is this side that reads it as what it is.
 *
 * `routes/peer-door-layer.ts` makes the live deps and registers the doors. Nothing here logs a text or a name.
 */
import { randomUUID } from 'node:crypto';

import { type MessageService, type MessageTarget, TO_APPROVE_TEXT_MAX } from '@overdeck/contracts';

import { type AccessTokenScope, scopeSatisfies } from '../../../lib/access-tokens.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../../lib/agents/identity.js';
import type { QueueGrant } from '../../../lib/fleet/queue-admit.js';
import { lookupConversation } from '../../../lib/overdeck/conversation-diffs.js';
import { promptAuthorityRefusal, tokensFromLaunchMetadata } from '../../../lib/terminal-backends/prompt-guard.js';
import type { HeldAct, HeldRequest, HeldRequestHandler } from '../foreign-peer-fence.js';
import { credentialNow, grantOf } from '../queue-grant.js';
import { credentialScopes, type DashboardCredential } from '../routes/dashboard-auth.js';
import { approvalGate, isPassed, type ApprovalGate, type ApprovedMessage, type GateDoor, type RunResult, type WrittenMessage } from './approval-gate.js';
import { approvedWriter, safeWriterName } from './approved-writer.js';
import { isDeftToolId } from './factory-queue.js';
import { livePeers } from './peer-owners.js';
import { answerText, type DoorAnswer, errorOf, giveApproved, questionsOf, teamAdmissionAnswer, type TeamAnswer } from './team-door.js';

/** What the gate stores of a request, besides its text. Plain data, which survives a restart. */
export interface PeerRequest {
  readonly act: HeldAct;
  readonly path: HeldRequest['path'];
  /** The conversation or agent, by its full name. */
  readonly target: string | null;
  readonly peer: string;
  readonly peerName: string;
  readonly grant: QueueGrant;
  readonly body: Record<string, unknown>;
}

/** The body that waits for an answer. */
interface PeerAnswer extends Record<string, unknown>, Pick<TeamAnswer, 'questions' | 'answers'> {
  readonly toolUseId: string;
}

/** The open questions of a session, as the agent asked them. */
export type OpenQuestions = ReadonlyArray<{ readonly toolId: string; readonly questions: TeamAnswer['questions'] }>;

/** A start, as the peer asked for it. */
export type PeerStart = Pick<PeerRequest, 'act' | 'path' | 'target' | 'body'>;

export interface PeerDoorDeps {
  ownerName(): Promise<string | null>;
  /** As the two message routes deliver, in the name of `credential`. Composer commands are refused. */
  message(to: { readonly conversation: string } | { readonly agent: string }, text: string, credential: DashboardCredential): Promise<DoorAnswer>;
  openQuestions(agentId: string): Promise<OpenQuestions>;
  /** Exactly this question, or the code `decision-closed`. `answeredBy` is how the agent reads who answered. */
  answer(agentId: string, given: { readonly toolUseId: string; readonly answers: readonly string[] }, answeredBy: string): Promise<DoorAnswer>;
  /** What is wrong with the body of a start, as its route says it. Null when it may wait. */
  check(start: PeerStart): string | null;
  /** Calls the handler of the route with the access that the peer has now. */
  start(start: PeerStart, credential: DashboardCredential): Promise<DoorAnswer>;
}

/** A request that may wait, or the answer that it gets at once. */
type Prepared = Pick<PeerRequest, 'target' | 'body'> & Pick<WrittenMessage, 'text' | 'context'> & {
  readonly to: Partial<MessageTarget>;
  readonly label: string;
  /** When the request is something else than its route says. */
  readonly act?: HeldAct;
};

/** An answer as it came. `answersTo` gets the number of questions that the named one asks. */
interface SentAnswer {
  readonly toolUseId: unknown;
  answersTo(questions: number): unknown;
}

const SCOPE: Readonly<Record<HeldAct, AccessTokenScope>> = {
  message: 'tell', answer: 'approve', conversation: 'operate', worker: 'operate', 'issue-start': 'operate', lane: 'operate',
};

const serviceOf = (peer: string): Extract<MessageService, 'machine' | 'app'> => (peer.startsWith('machine:') ? 'machine' : 'app');
const refused = (status: number, error: string, code?: string): DoorAnswer => ({ status, body: { error, ...(code === undefined ? {} : { code }) } });
const isAnswer = (value: Prepared | DoorAnswer): value is DoorAnswer => 'status' in value;

/** Overdeck or the harness may run such a text as a command. */
const isCommand = (text: string): boolean => text.trim().startsWith('/');
const NO_COMMAND = "The words of another person's machine or app cannot start with /.";

/** How Overdeck opens the words of the owner's own answer. No text of a peer reaches an agent with it in front. */
const OWNERS_ANSWER = /^\s*operator answered the pending question/i;
const NOT_THE_OWNER = 'The words of another person\'s machine or app cannot start with "Operator answered the pending question".';
const UNREADABLE = 'The answers in this message cannot be read. Send them as answers, one for each question.';
const claimsOwnersAnswer = (text: unknown): boolean => typeof text === 'string' && OWNERS_ANSWER.test(text);
const namedQuestion = (id: unknown): string | undefined => (typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined);

/** The answers of a message, for a sender that gives no `answers`. Null when they cannot be read. */
function answersIn(message: unknown, questions: number): unknown {
  if (!claimsOwnersAnswer(message)) return [message];
  const text = message as string;
  // One answer is all that follows the first `A:`, so an answer with empty lines stays whole.
  const parts = questions === 1 ? [text] : text.split('\n\nQ: ').slice(1);
  const answers = parts.map((part) => (part.includes('\nA: ') ? part.slice(part.indexOf('\nA: ') + 4) : ''));
  return answers.length > 0 && answers.every((answer) => answer.trim() !== '') ? answers : null;
}

/** After a countdown nobody may have read the words, so the agent hears that first. Null after a press: then it gets exactly what the owner saw. */
function noticeOf(peer: string, writer: ApprovedMessage['writer']): string | null {
  const what = serviceOf(peer) === 'machine' ? 'a machine' : 'an app';
  return writer.automatic ? `This message is from ${what} of somebody else: ${approvedWriter('Overdeck', writer)}.` : null;
}

function wordsFor(peer: string, { text, writer }: Pick<ApprovedMessage, 'text' | 'writer'>): string {
  const notice = noticeOf(peer, writer);
  return notice === null ? text : `${notice}\n\n${text}`;
}

/** Stands before "answered the pending question". */
function answeredBy({ peer, peerName }: PeerRequest, writer: ApprovedMessage['writer']): string {
  const what = `Somebody else's ${serviceOf(peer)}`;
  return writer.automatic ? `${what}, ${approvedWriter('Overdeck', writer)},` : `${what} "${safeWriterName(peerName) ?? peer}", approved by the owner of this Overdeck,`;
}

/** The conversation or the agent that `target` names, as the message routes find it. `session` is what asks its questions. Null when there is none. */
function receiverOf({ path, target }: Pick<HeldRequest, 'path' | 'target'>): { name: string; session: string; to: Partial<MessageTarget>; refusal(peer: string): string | null } | null {
  const id = path.startsWith('/api/agents/') ? normalizeAgentId(target ?? '') : null;
  if (id !== null && !id.startsWith('conv-')) {
    const state = getAgentState(id);
    // A worker takes messages only from the agent of its issue, its parent and the operator. Better to hear that now than after the yes.
    return state && { name: id, session: id, to: { issueId: state.issueId ?? null }, refusal: (peer) => promptAuthorityRefusal(tokensFromLaunchMetadata(state), { id: peer }) };
  }
  const conversation = lookupConversation(id ?? target ?? '');
  return conversation && { name: id ?? conversation.name, session: id ?? conversation.tmuxSession, to: { conversation: conversation.name }, refusal: () => null };
}

const noReceiver = ({ path, target }: HeldRequest): DoorAnswer => refused(404, path.startsWith('/api/agents/') ? `Agent not found: ${target}` : 'Conversation not found');

function prepareMessage(request: HeldRequest, { message }: Record<string, unknown>): Prepared | DoorAnswer {
  if (typeof message !== 'string' || message.trim() === '') return refused(400, 'Message required');
  const receiver = receiverOf(request);
  if (receiver === null) return noReceiver(request);
  const refusal = receiver.refusal(request.peer);
  if (refusal !== null) return refused(403, refusal, 'sender-refused');
  // Ids, attachments and confirmations of the sender mean nothing here.
  return { target: receiver.name, body: { message }, text: message, to: receiver.to, label: receiver.to.conversation ? 'Message' : `Message to ${receiver.name}` };
}

async function prepareAnswer(request: HeldRequest, sent: SentAnswer, deps: PeerDoorDeps): Promise<Prepared | DoorAnswer> {
  const receiver = receiverOf(request);
  if (receiver === null) return noReceiver(request);
  const open = await deps.openQuestions(receiver.session);
  if (sent.toolUseId === undefined && open.length > 1) return refused(400, 'This agent has several open questions. Name one with toolUseId.');
  const asked = sent.toolUseId === undefined ? open[0] : open.find(({ toolId }) => toolId === sent.toolUseId);
  if (asked === undefined) return refused(409, 'This question was already answered or withdrawn.', 'decision-closed');
  // Deft records the operator as the one who decided, and a menu takes a bare label, so neither could name this peer.
  if (isDeftToolId(asked.toolId)) return refused(403, 'Only the owner of this Overdeck can answer a question of Deft.', 'owner-only');
  const answers = sent.answersTo(asked.questions.length);
  if (answers === null) return refused(400, UNREADABLE);
  if (!Array.isArray(answers) || answers.length === 0 || !answers.every((answer): answer is string => typeof answer === 'string' && answer.trim() !== '')) {
    return refused(400, 'answers must be a list of texts that are not empty');
  }
  // The agent would not get the answers that are too many, and the owner would approve them.
  if (answers.length > asked.questions.length) return refused(400, `This question takes at most ${asked.questions.length} answers.`);
  const questions = asked.questions.map(({ question, context }) => ({ question, ...(context === undefined ? {} : { context }) }));
  const body: PeerAnswer = { toolUseId: asked.toolId, questions, answers };
  return {
    target: receiver.session, body, text: answerText(body), to: receiver.to, label: `Answer to ${receiver.name}`,
    context: async () => ({ quoted: questionsOf(body), quotedWriter: receiver.name }),
  };
}

/** A message that answers a question: the answer tools send one for a conversation, and so does the page of a linked dashboard. */
async function prepareMessageAnswer(request: HeldRequest, sent: Record<string, unknown>, deps: PeerDoorDeps): Promise<Prepared | DoorAnswer> {
  const prepared = await prepareAnswer(request, {
    toolUseId: namedQuestion(sent['answersToolUseId']),
    answersTo: (questions) => sent['answers'] ?? answersIn(sent['message'], questions),
  }, deps);
  return isAnswer(prepared) ? prepared : { ...prepared, act: 'answer' };
}

type StartAct = Exclude<HeldAct, 'message' | 'answer'>;

/** `words` is the field that a model reads. An issue starts with the words of its plan. */
const STARTS: Readonly<Record<StartAct, { readonly label: string; readonly words: string | null; sentence(issueId: string | null): string }>> = {
  conversation: { label: 'New conversation', words: 'message', sentence: () => 'Start a conversation.' },
  worker: { label: 'New worker', words: 'prompt', sentence: (issueId) => `Start a worker for ${issueId}.` },
  'issue-start': { label: 'Start of an issue', words: null, sentence: (issueId) => `Start ${issueId}.` },
  lane: { label: 'New lane', words: 'brief', sentence: () => 'Start a lane.' },
};

export const ONLY_HERE = "Another person's app can start work only on this computer, without files and without a wanted capability.";
const ELSEWHERE_OR_FILES = ['machine', 'a2a', 'attachments', 'draftId'] as const;

const textIn = (body: Record<string, unknown>, field: string | null): string | null => {
  const value = field === null ? null : body[field];
  return typeof value === 'string' ? value : null;
};
const issueOf = ({ act, target, body }: Pick<PeerStart, 'act' | 'target' | 'body'>): string | null =>
  (act === 'issue-start' ? target : textIn(body, 'issueId'))?.toUpperCase() ?? null;

/** So that no name and no value looks like a second field. */
const inOneLine = (text: string): string => (/[\r\n]/.test(text) ? JSON.stringify(text) : text);

/**
 * The whole request for the owner to read. Every field is there, also one that Overdeck does not know. The words are
 * quoted, so they cannot pass for a field.
 */
export function startText(start: Pick<PeerStart, 'target' | 'body'> & { readonly act: StartAct }): string {
  const { sentence, words } = STARTS[start.act];
  const others = Object.entries(start.body)
    .filter(([key, value]) => key !== words && value !== null && value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${inOneLine(key)}: ${typeof value === 'string' ? inOneLine(value) : JSON.stringify(value)}`);
  const quoted = textIn(start.body, words)?.trim().replace(/^/gm, '> ') ?? '';
  return [sentence(issueOf(start)), quoted === '> ' ? '' : quoted, others.length === 0 ? '' : ['With:', ...others].join('\n')].filter((part) => part !== '').join('\n\n');
}

function prepareStart({ act, path, target }: HeldRequest & { readonly act: StartAct }, body: Record<string, unknown>, deps: PeerDoorDeps): Prepared | DoorAnswer {
  if (ELSEWHERE_OR_FILES.some((field) => body[field] !== undefined && body[field] !== null)) return refused(400, ONLY_HERE);
  const wrong = deps.check({ act, path, target, body });
  if (wrong !== null) return refused(400, wrong);
  const { label, words } = STARTS[act];
  if (isCommand(textIn(body, words) ?? '')) return refused(400, NO_COMMAND);
  if ([textIn(body, words), textIn(body, 'briefHeader')].some(claimsOwnersAnswer)) return refused(400, NOT_THE_OWNER);
  return {
    target, body, text: startText({ act, target, body }), label,
    to: { issueId: issueOf({ act, target, body }), projectKey: textIn(body, act === 'lane' ? 'project' : 'projectKey') },
  };
}

async function runStart(request: PeerRequest & { readonly act: StartAct }, as: ApprovedMessage, credential: DashboardCredential, deps: PeerDoorDeps): Promise<RunResult> {
  const { act, path, target, peer, body } = request;
  if (as.text !== startText(request)) return { ok: false, reason: 'A start cannot be edited here. Approve it unchanged, or decline it.' };
  const { words } = STARTS[act];
  const text = textIn(body, words);
  const notice = noticeOf(peer, as.writer);
  // The header of a lane stands above its brief in the same file.
  const header = act === 'lane' ? textIn(body, 'briefHeader') : null;
  const told = {
    ...body,
    ...(words === null || text === null ? {} : { [words]: wordsFor(peer, { text, writer: as.writer }) }),
    ...(header === null || notice === null ? {} : { briefHeader: `${notice} ${header}` }),
  };
  const answer = await deps.start({ act, path, target, body: told }, credential);
  return answer.status < 400 ? { ok: true } : { ok: false, reason: errorOf(answer) };
}

async function prepare(request: HeldRequest, body: Record<string, unknown>, deps: PeerDoorDeps): Promise<Prepared | DoorAnswer> {
  switch (request.act) {
    case 'message':
      return namedQuestion(body['answersToolUseId']) !== undefined || claimsOwnersAnswer(body['message'])
        ? prepareMessageAnswer(request, body, deps)
        : prepareMessage(request, body);
    case 'answer': return prepareAnswer(request, { toolUseId: body['toolUseId'], answersTo: () => body['answers'] }, deps);
    default: return prepareStart({ ...request, act: request.act }, body, deps);
  }
}

async function run(request: PeerRequest, as: ApprovedMessage, credential: DashboardCredential, deps: PeerDoorDeps): Promise<RunResult> {
  const { act, path, peer, target, body } = request;
  if (act !== 'message' && act !== 'answer') return runStart({ ...request, act }, as, credential, deps);
  if (target === null) throw new Error('a message and an answer name who gets them');
  if (act === 'answer') {
    const { toolUseId, questions, answers } = body as PeerAnswer;
    return giveApproved({ questions, answers }, as.text, (given) => deps.answer(target, { toolUseId, answers: given }, answeredBy(request, as.writer)));
  }
  const answer = await deps.message(path.startsWith('/api/agents/') ? { agent: target } : { conversation: target }, wordsFor(peer, as), credential);
  return answer.status < 400 ? { ok: true } : { ok: false, reason: errorOf(answer) };
}

function peerDoor(name: 'machine' | 'app', deps: PeerDoorDeps): GateDoor<PeerRequest> {
  return {
    name,
    account: ({ peer }) => peer,
    async tell() {
      // The peer read it in the answer to its request.
    },
    async allowed({ grant, act }) {
      return credentialNow(grant, SCOPE[act]) !== null;
    },
    // A start, and the several answers that `giveApproved` cannot split.
    fixedText: ({ act, body }) => (act === 'answer' ? (body as PeerAnswer).answers.length > 1 : act !== 'message'),
    async current() {
      return 'same';
    },
    async run(request, as) {
      const credential = credentialNow(request.grant, SCOPE[request.act]);
      if (credential === null) return { ok: false, reason: `${request.peerName} has no access any more.` };
      if (isCommand(as.text)) return { ok: false, reason: NO_COMMAND };
      return run(request, as, credential, deps);
    },
  };
}

export interface PeerDoors {
  readonly doors: readonly GateDoor<PeerRequest>[];
  /** Keeps a request for the owner, or says at once why it cannot wait. */
  readonly handle: HeldRequestHandler;
}

export function makePeerDoors(deps: PeerDoorDeps, gate: Pick<ApprovalGate, 'admit'> = approvalGate): PeerDoors {
  return {
    doors: [peerDoor('machine', deps), peerDoor('app', deps)],
    async handle(request, sent) {
      const { path, peer, credential } = request;
      const prepared = await prepare(request, sent, deps);
      if (isAnswer(prepared)) return prepared;
      const { target, body, text, to, label, context } = prepared;
      const act = prepared.act ?? request.act;
      // A message needs less than an answer, and the route of the message asked for no more.
      if (act !== request.act && !scopeSatisfies(credentialScopes(credential), SCOPE[act])) {
        return refused(403, 'To answer a question, this machine or app needs the approve scope.', 'insufficient_scope');
      }
      if (isCommand(text)) return refused(400, NO_COMMAND);
      if (text.length > TO_APPROVE_TEXT_MAX) return refused(413, `This is too long to wait for the owner: at most ${TO_APPROVE_TEXT_MAX} characters.`);
      const grant = grantOf(credential);
      if (grant === null) throw new Error('a request without a credential of its own is no request of a peer');

      const peerName = livePeers().get(peer) ?? peer;
      const owner = await deps.ownerName();
      const payload: PeerRequest = { act, path, target, peer, peerName, grant, body };
      const admission = await gate.admit({
        door: serviceOf(peer),
        eventKey: `peer:${randomUUID()}`,
        payload,
        writer: { id: peer, name: peerName },
        owner: { id: null, name: owner },
        read: async () => ({
          target: { issueId: null, conversation: null, projectKey: null, projects: [], ...to },
          place: { key: peer, label },
          threadKey: `${act}:${target ?? path}`,
          text,
          ...(context === undefined ? {} : { context }),
        }),
      });
      if (isPassed(admission)) throw new Error("a request of somebody else's machine or app never passes by itself");
      if ('waits' in admission) {
        const { status, body: says } = teamAdmissionAnswer(admission, owner);
        // An older Overdeck on the other side prints `error`.
        return { status, body: { ...says, code: 'waits-for-approval', error: says['message'] } };
      }
      const { refused: why } = admission;
      if (why === 'disconnected') throw new Error('the gate refused a request of a peer without a reason');
      return teamAdmissionAnswer({ refused: why }, owner);
    },
  };
}
