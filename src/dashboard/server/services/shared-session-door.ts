/**
 * The door of shared sessions at the approval gate (PAN-7885): what a guest sends waits in "To approve" until the data
 * owner approves it. `PeerHub` asks `guestPromptGate` before its queue sees a prompt. The owner passes, known by GitHub
 * id, also as a guest from a second machine.
 *
 * The writer is who pressed Send. When a controller sends the suggestion of another guest, the controller is the
 * writer, or else they could put words under the name of somebody whose prompts go on by themselves. The label of the
 * place names the author of the suggestion, and the shared view credits them.
 *
 * The account of the door is the short code of the share. So `forgetAccount` is the whole end of a share: its entries
 * end, their words are deleted, and the rule for a guest goes with them.
 *
 * An approval only queues the prompt, because the queue may wait for a whole turn of the agent. When the delivery fails
 * after that, the entry gets the sentence that its writer and the owner read (PAN-8439). Nothing here logs a text or a
 * name.
 */
import type { ShareIdentity, SharedSubmitReason } from '@overdeck/contracts';

import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { failSentForeignMessage, listForeignMessagePeople, listForeignMessagesOfWriter, listLiveForeignMessages } from '../../../lib/overdeck/foreign-message-records.js';
import type { ControllerSendResult, GuestPromptInput, HostHub, PeerHubDeps } from '../sharing/peer-hub.js';
import { approvalGate, isPassed, type AccountFacts, type ApprovalGate, type GateDoor, type RunResult } from './approval-gate.js';
import { writerStatusOf } from './approval-writer-status.js';
import { approvedWriter } from './approved-writer.js';

const SERVICE = 'shared-session';
const EXCERPT_MAX_CHARS = 200;

/** What the gate stores of a prompt, besides its text. Plain data, which survives a restart. */
export interface GuestPrompt extends GuestPromptInput {
  readonly shortCode: string;
  readonly conversation: string;
  /** The beginning of the prompt, for the writer's own list. */
  readonly excerpt: string;
}

const FACTS: AccountFacts<GuestPrompt> = {
  account: ({ shortCode }) => shortCode,
  // A prompt has no files, and this is the key of no set.
  fileKey: () => '',
};

const NOT_QUEUED: Record<Extract<ControllerSendResult, { ok: false }>['reason'], string> = {
  invalid_prompt: 'A prompt cannot be empty, start with /, ! or #, or contain control characters.',
  too_long: 'A prompt can have at most 8,000 characters.',
  queue_full: '20 prompts wait for the agent already. Try again later.',
};

/** What the writer of an approved prompt and the owner read when it was not delivered after all. */
const NOT_DELIVERED = 'The prompt was not delivered, because the conversation did not take it.';
const FAILED: Partial<Record<SharedSubmitReason, string>> = {
  delivery_unknown: 'The prompt may not have reached the agent, because its delivery broke off.',
  grant_revoked: 'The prompt was not delivered, because its writer may not send prompts any more.',
};

const eventKeyOf = ({ shortCode, writer, clientId }: GuestPrompt): string => `share:${shortCode}:${writer.githubId}:${clientId}`;

/** Stores the failure of an approved prompt, then tells a controller. A contributor has the hub's `submit-ack` (D-4). */
function deliveryFailed(hub: HostHub, prompt: GuestPrompt, reason: SharedSubmitReason): void {
  const text = FAILED[reason] ?? NOT_DELIVERED;
  try {
    // False: the entry was deleted in the meantime.
    failSentForeignMessage(eventKeyOf(prompt), text, Date.now());
  } catch {
    console.warn('[to-approve] the failed delivery of a shared prompt could not be stored');
  }
  if (prompt.source === 'controller') hub.tellWriter(prompt, { state: 'ended', text, excerpt: prompt.excerpt });
}

function liveHub(hubOf: (shortCode: string) => HostHub | null, shortCode: string): HostHub {
  const hub = hubOf(shortCode);
  if (hub === null) throw new Error('the shared session is not connected');
  return hub;
}

export function sharedSessionDoor(hubOf: (shortCode: string) => HostHub | null): GateDoor<GuestPrompt> {
  return {
    name: SERVICE,
    account: FACTS.account,
    async status(prompt, status, text) {
      hubOf(prompt.shortCode)?.tellWriter(prompt, { state: status === 'approved' ? 'approved' : 'waits', text, excerpt: prompt.excerpt });
    },
    async tell(prompt, text) {
      hubOf(prompt.shortCode)?.tellWriter(prompt, { state: 'ended', text, excerpt: prompt.excerpt });
    },
    async allowed({ shortCode, writer, source }) {
      const standing = liveHub(hubOf, shortCode).standingOf(writer.githubId, source);
      // `false` ends an entry for good, so it is no answer while nobody knows who is in the room.
      if (standing === null) throw new Error('the people of the shared session are not known yet');
      return standing;
    },
    async current() {
      return 'same';
    },
    async run(prompt, as): Promise<RunResult> {
      const hub = hubOf(prompt.shortCode);
      if (hub === null) return { ok: false, reason: 'The shared session is not connected now. Try again in a moment.' };
      const note = as.writer.automatic ? `This prompt is from a guest of the shared session: ${approvedWriter('GitHub', as.writer)}.` : null;
      const queued = hub.enqueueApproved(prompt, as.text, note, (reason) => deliveryFailed(hub, prompt, reason));
      return queued.ok ? { ok: true } : { ok: false, reason: NOT_QUEUED[queued.reason] };
    },
  };
}

const nameOf = ({ githubId, login }: ShareIdentity): { id: string; name: string } => ({ id: String(githubId), name: login });

/** What the hub of one share asks before it queues a prompt. */
export function guestPromptGate(shortCode: string, conversation: string, gate: Pick<ApprovalGate, 'admit'> = approvalGate): PeerHubDeps['gate'] {
  return {
    async admit(input, text, owner, holds) {
      const { clientId, writer, draft } = input;
      const prompt: GuestPrompt = { ...input, shortCode, conversation, excerpt: text.slice(0, EXCERPT_MAX_CHARS) };
      const admission = await gate.admit({
        door: SERVICE,
        eventKey: eventKeyOf(prompt),
        payload: prompt,
        writer: nameOf(writer),
        owner: nameOf(owner),
        holds,
        read: async () => {
          const title = getConversationByName(conversation)?.title || conversation;
          return {
            target: { issueId: null, conversation, projectKey: null, projects: [] },
            place: { key: shortCode, label: draft === null ? title : `${title} · suggested by @${draft.login}` },
            // The gate merges equal texts of one thread, and the second press would then get no answer.
            threadKey: `share:${shortCode}:${clientId}`,
            text,
          };
        },
      });
      if (isPassed(admission)) return 'passed';
      return 'waits' in admission ? 'waits' : 'refused';
    },
    statuses(githubId) {
      const rows = listForeignMessagesOfWriter(SERVICE, String(githubId))
        .map((record) => ({ record, prompt: record.payload as GuestPrompt }))
        // The words of an ended share are deleted, and its payload with them.
        .filter(({ prompt }) => prompt.shortCode === shortCode);
      const live = rows.filter(({ record }) => record.endedAtMs === null);
      const last = rows.filter(({ record }) => record.endedAtMs !== null)
        .sort((a, b) => (b.record.endedAtMs ?? 0) - (a.record.endedAtMs ?? 0))[0];
      return [...live, ...(last === undefined ? [] : [last])]
        .map(({ record, prompt }) => ({ clientId: prompt.clientId, excerpt: prompt.excerpt, ...writerStatusOf(record) }));
    },
  };
}

/** The share ended: its waiting prompts end with it, and so do the rules for its guests. */
export function endSharedPrompts(shortCode: string): void {
  try {
    approvalGate.forgetAccount(SERVICE, shortCode, FACTS);
  } catch {
    console.warn('[to-approve] the prompts of an ended shared session could not be ended; the next start tries again');
  }
}

/** Ends what belongs to no share of `codes`, which are all shares that this machine has. */
export function endPromptsWithoutShare(codes: ReadonlySet<string>): void {
  const known = new Set([
    ...listLiveForeignMessages().filter(({ door }) => door === SERVICE).map(({ payload }) => FACTS.account(payload as GuestPrompt)),
    ...listForeignMessagePeople().filter(({ door }) => door === SERVICE).map(({ account }) => account),
  ]);
  for (const code of known) if (!codes.has(code)) endSharedPrompts(code);
}
