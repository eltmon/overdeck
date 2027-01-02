/**
 * Registers the doors of other people's machines and apps at the approval gate (PAN-7886), and hands the request gate the
 * function that keeps their requests. Layers are built before the server listens. A peer dashboard has no gate and no door,
 * so there the request gate answers 503.
 *
 * Here is also which handler of a route starts what the owner approved, and which parser checks it on arrival. An issue
 * starts through Effect services, and an approval runs outside that route, so this layer keeps the server's services.
 */
import { Effect, Layer } from 'effect';

import { onAccessTokensRevoked } from '../../../lib/access-tokens.js';
import { PARENT_ID_RE, startWorker } from '../../../lib/agents/worker/start.js';
import { hostsMachineLinks } from '../../../lib/boot-gates.js';
import { RALLY_ID } from '../../../lib/issue-id-pattern.js';
import { generateAiTitle } from '../../../lib/overdeck/conversation-reads.js';
import { handleConversationCreate } from '../../../lib/overdeck/conversation-runtime.js';
import { decodeDoorResponse } from '../../../lib/overdeck/scheduled-message-delivery.js';
import { setHeldRequestHandler } from '../foreign-peer-fence.js';
import { messageCallerFromCredential } from '../message-caller.js';
import { grantOf } from '../queue-grant.js';
import { type AccountFacts, approvalGate } from '../services/approval-gate.js';
import { sendConversationMessageAs } from '../services/conversation-message-door.js';
import { githubOwner } from '../services/gate-owners.js';
import { makePeerDoors, ONLY_HERE, type PeerRequest, type PeerStart } from '../services/peer-door.js';
import { hasActiveRecord, peerOfRecord } from '../services/peer-owners.js';
import type { DoorAnswer } from '../services/team-door.js';
import { handleAgentMessage } from './agents/messaging.js';
import { answerQuestionForOperator, pendingQuestionsOfSession } from './agents/permissions.js';
import { spawnIssueAgentForRoute } from './agents/spawn-issue.js';
import { conversationReadDependencies } from './conversations.js';
import type { DashboardCredential } from './dashboard-auth.js';
import { defaultFleetWorkerDeps, fleetCaller, handleFleetConversation, handleFleetIssueStart, handleFleetWorker, parseNeeds } from './fleet-work.js';
import { handleLaneLaunch, parseLaneLaunchBody } from './lanes.js';
import { handleWorkLaneLaunch, parseOwnerLaneBody } from './machines-work-lanes.js';
import { defaultIssueStartDoorDeps, handleWorkConversation, handleWorkIssueStart, handleWorkWorker, parseGitOrigin } from './machines-work.js';
import { asksForMatch, parseStartWorkerBody, startWorkerFromBody, tokenActor } from './workers.js';

type StartServices = Effect.Services<ReturnType<typeof spawnIssueAgentForRoute>>;
type RunWithServices = <A, E>(effect: Effect.Effect<A, E, StartServices>) => Promise<A>;

/** A request of a peer has no files, and this is the key of no set. */
const FACTS: AccountFacts<PeerRequest> = { account: ({ peer }) => peer, fileKey: () => '' };

const ISSUE_ID = new RegExp(`^(?:${RALLY_ID}|[A-Z0-9]+-[0-9]+)$`, 'i');
/** The words of a stranger are never stored as typed by the operator. */
const STARTED_BY_A_PEER = { startedBy: 'unknown' } as const;

/** What the body alone shows. The project, the budget and the model are checked after the yes, and the card shows that error. */
function wrongWith({ act, path, target, body }: PeerStart): string | null {
  if (asksForMatch(body)) return ONLY_HERE;
  const issueId = act === 'issue-start' ? target : body['issueId'] ?? null;
  if (issueId !== null && (typeof issueId !== 'string' || !ISSUE_ID.test(issueId))) return 'issueId must be the id of an issue, for example ABC-12';
  const needs = parseNeeds(body['needs']);
  if (typeof needs === 'string') return needs;
  const ofMachine = path.startsWith('/api/machines/work/');
  if (act === 'lane') {
    const parsed = ofMachine ? parseOwnerLaneBody(body) : parseLaneLaunchBody(body);
    return parsed.ok ? null : parsed.error;
  }
  if (ofMachine && parseGitOrigin(body) === undefined) return 'gitOrigin must be a repository slug or null';
  if (act === 'worker') {
    const parentId = body['parentId'] ?? null;
    if (parentId !== null && (typeof parentId !== 'string' || !PARENT_ID_RE.test(parentId))) return 'parentId must be an agent id or conversation';
    const parsed = parseStartWorkerBody(body);
    return parsed.ok ? null : parsed.error;
  }
  const { message } = body;
  if (act === 'conversation' && typeof message !== 'string' && (message !== undefined || path !== '/api/conversations')) return 'message must be a string';
  const noText = ['projectKey', 'model', 'harness', 'effort'].find((field) => body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string');
  return noText === undefined ? null : `${noText} must be a string`;
}

/** The caller of a fleet route, as the route makes it, but never for another computer. */
function callerHere(credential: DashboardCredential) {
  const caller = fleetCaller(credential, undefined);
  if (caller === null) throw new Error('an app has a credential of its own, so it is always a caller');
  return { ...caller, localOnly: true, mayCreateFly: false };
}

async function startAs({ path, target, body }: PeerStart, credential: DashboardCredential, run: RunWithServices): Promise<DoorAnswer> {
  switch (path) {
    case '/api/machines/work/conversations': return decodeDoorResponse(await handleWorkConversation(credential, body));
    case '/api/machines/work/workers': return decodeDoorResponse(await handleWorkWorker(credential, body));
    case '/api/machines/work/lanes': return decodeDoorResponse(await handleWorkLaneLaunch(credential, body));
    case '/api/machines/work/issues/:id/start':
      return decodeDoorResponse(await run(handleWorkIssueStart(credential, target ?? '', body, defaultIssueStartDoorDeps)));
    case '/api/fleet/conversations': return decodeDoorResponse(await handleFleetConversation(body, { ...callerHere(credential), startOrigin: STARTED_BY_A_PEER }));
    case '/api/fleet/workers': return decodeDoorResponse(await handleFleetWorker(body, callerHere(credential)));
    case '/api/fleet/issues/:id/start':
      return decodeDoorResponse(await run(handleFleetIssueStart(target ?? '', body, callerHere(credential), { ...defaultFleetWorkerDeps(), spawn: spawnIssueAgentForRoute })));
    case '/api/conversations':
      return decodeDoorResponse(await handleConversationCreate(body, {
        generateAiTitle: (name, message) => generateAiTitle(name, message, conversationReadDependencies),
        startOrigin: STARTED_BY_A_PEER,
      }));
    case '/api/workers': return startWorkerFromBody(body, startWorker, tokenActor(credential), {}, grantOf(credential));
    case '/api/lanes': {
      const parsed = parseLaneLaunchBody(body);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
      // `viaChannel` also refuses to continue or to stop a lane on a third computer.
      return decodeDoorResponse(await handleLaneLaunch(parsed.request, { viaChannel: true, caller: callerHere(credential) }));
    }
    default: throw new Error(`${path} starts nothing`);
  }
}

export const peerDoorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!hostsMachineLinks()) return;
    const run = Effect.runPromiseWith(yield* Effect.context<StartServices>());
    const { doors, handle } = makePeerDoors({
      ownerName: async () => (await githubOwner()).name,
      async message(to, text, credential) {
        if ('conversation' in to) return decodeDoorResponse(await sendConversationMessageAs(credential, to.conversation, { message: text }));
        const from = messageCallerFromCredential(credential);
        if (!from.ok) return from;
        return decodeDoorResponse(await handleAgentMessage(to.agent, text, undefined, { from: from.caller, authorizeComposerCommand: () => false }));
      },
      openQuestions: pendingQuestionsOfSession,
      async answer(agentId, given, answeredBy) {
        const { status = 200, body } = await answerQuestionForOperator(agentId, { ...given }, undefined, { exactToolUseId: true, answeredBy });
        return { status, body };
      },
      check: wrongWith,
      start: (start, credential) => startAs(start, credential, run),
    });
    const undo = [
      ...doors.map((door) => approvalGate.register(door)),
      // What a peer sent ends with its last credential. An app that signed in gets a new token at each refresh, so there only the yes finds out.
      onAccessTokensRevoked((record) => {
        const peer = peerOfRecord(record);
        if (peer === null || peer.startsWith('oauth:') || hasActiveRecord(peer)) return;
        approvalGate.forgetAccount(peer.startsWith('machine:') ? 'machine' : 'app', peer, FACTS);
      }),
    ];
    setHeldRequestHandler(handle);
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      setHeldRequestHandler(null);
      for (const end of undo) end();
    }));
  }),
);
