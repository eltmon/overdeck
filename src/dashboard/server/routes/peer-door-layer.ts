/**
 * Registers the doors of other people's machines and apps at the approval gate (PAN-7886), and hands the request gate the
 * function that keeps their requests. Layers are built before the server listens. A peer dashboard has no gate and no door,
 * so there the request gate answers 503.
 */
import { Effect, Layer } from 'effect';

import { onAccessTokensRevoked } from '../../../lib/access-tokens.js';
import { hostsMachineLinks } from '../../../lib/boot-gates.js';
import { decodeDoorResponse } from '../../../lib/overdeck/scheduled-message-delivery.js';
import { setHeldRequestHandler } from '../foreign-peer-fence.js';
import { messageCallerFromCredential } from '../message-caller.js';
import { type AccountFacts, approvalGate } from '../services/approval-gate.js';
import { sendConversationMessageAs } from '../services/conversation-message-door.js';
import { githubOwner } from '../services/gate-owners.js';
import { makePeerDoors, type PeerRequest } from '../services/peer-door.js';
import { hasActiveRecord, peerOfRecord } from '../services/peer-owners.js';
import { handleAgentMessage } from './agents/messaging.js';
import { answerQuestionForOperator, pendingQuestionsOfSession } from './agents/permissions.js';

/** A request of a peer has no files, and this is the key of no set. */
const FACTS: AccountFacts<PeerRequest> = { account: ({ peer }) => peer, fileKey: () => '' };

export const peerDoorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!hostsMachineLinks()) return;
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
