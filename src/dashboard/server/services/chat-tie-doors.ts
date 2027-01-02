/**
 * What the runner of the tied chat places reads of a conversation, and its two doors (PAN-7880 WI-2). A
 * read that fails throws, and the runner counts that as not free.
 */
import { overdeckMcpEnabledFor } from '../../../lib/mcp/overdeck-mcp-gate.js';
import { conversationHarnessAlive } from '../../../lib/overdeck/conversation-liveness.js';
import { conversationStoppedSince } from '../../../lib/overdeck/conversation-stop-marks.js';
import { resolveTiedConversation, type TiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import { readConversationUsageLimit } from '../../../lib/overdeck/conversation-usage-limit.js';
import { getConversationByName, isAgentConversationName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { paneHasBlockingChoiceMenu } from '../../../lib/pane-choice-menu.js';
import { resolveAgentPaneIo } from '../../../lib/terminal-backends/agent-pane-io.js';
import { endsInterrupted, readAnswerTo, type TieAnswer } from './chat-tie-answer.js';
import { hasOpenQuestion, pendingAsksOf } from './conversation-waits.js';
import type { DoorAnswer } from './delegation-conversations.js';
import { readConversationActivity, type ConversationActivity } from './linear-conversation-activity.js';

export type TieConversation = LegacyConversation;

export interface TieDoors {
  /** What the tie means now. */
  resolve(name: string): TiedConversation;
  conversation(name: string): TieConversation | null;
  stoppedOnPurpose(name: string): boolean;
  /** Its harness runs. */
  alive(conversation: TieConversation): Promise<boolean>;
  activity(name: string): Promise<ConversationActivity>;
  /** How many questions and permission requests hold its turn until the operator answers, also when its session ended at one. */
  pendingAsks(name: string): Promise<number>;
  /** A question that it asked without stopping is open, or its answer is on its way (PAN-8481). */
  openQuestion(name: string): Promise<boolean>;
  menuOpen(conversation: TieConversation): Promise<boolean>;
  /** Its last turn ended on a usage limit that holds `now`, or that is `over`; else null. */
  usageLimit(conversation: TieConversation): Promise<'now' | 'over' | null>;
  /** It has the tools of a connected chat: files for an answer (PAN-8250), and a later message (PAN-8348). */
  canAttach(conversation: Pick<TieConversation, 'name' | 'harness'>): Promise<boolean>;
  resume(name: string): Promise<DoorAnswer>;
  deliver(name: string, message: string): Promise<DoorAnswer>;
  answerTo(name: string, messageId: string): Promise<TieAnswer>;
}

/** How many lines of the pane can hold a menu, as `scheduled-message-delivery.ts` reads it. */
const MENU_LINES = 90;

export function defaultTieDoors(): TieDoors {
  return {
    resolve: (name) => resolveTiedConversation(name),
    conversation: getConversationByName,
    stoppedOnPurpose: (name) => conversationStoppedSince(name, 0),
    alive: async ({ status, tmuxSession }) => status !== 'ended' && (await conversationHarnessAlive(tmuxSession)),
    async activity(name) {
      const activity = await readConversationActivity(name);
      if (activity.kind !== 'read' || activity.turnEnded || activity.isWorking) return activity;
      return (await endsInterrupted(name)) ? { ...activity, turnEnded: true } : activity;
    },
    pendingAsks: (name) => pendingAsksOf(name),
    openQuestion: async (name) => hasOpenQuestion(name),
    async menuOpen({ tmuxSession }) {
      const pane = await (await resolveAgentPaneIo(tmuxSession)).read(MENU_LINES);
      // tmux answers a missing pane with an empty screen, which a live session never shows.
      if (pane.trim() === '') throw new Error('the pane could not be read');
      return paneHasBlockingChoiceMenu(pane);
    },
    async usageLimit(conversation) {
      const limit = await readConversationUsageLimit(conversation);
      return limit === null ? null : limit.limited ? 'now' : 'over';
    },
    // The route takes only the token of a conversation, which the row of an agent does not have.
    canAttach: async ({ name, harness }) => !isAgentConversationName(name) && (await overdeckMcpEnabledFor(harness ?? 'claude-code').catch(() => false)),
    async resume(name) {
      const { handleConversationResume, resolveSessionFile, decodeDoorResponse } = await writeDoors();
      return decodeDoorResponse(await handleConversationResume(name, { sendResumeContract: false }, { resolveSessionFile }));
    },
    async deliver(name, message) {
      const { handleConversationMessage, resolveSessionFile, decodeDoorResponse } = await writeDoors();
      // D-12: the owner prompts, which also wakes a settled conversation.
      return decodeDoorResponse(await handleConversationMessage(name, { message }, { resolveSessionFile, generateAiTitle: async () => {}, origin: 'typed' }));
    },
    answerTo: (name, messageId) => readAnswerTo(name, messageId),
  };
}

/** Loaded when used: they bring in the whole launch path. */
async function writeDoors() {
  const [{ handleConversationMessage }, { resolveSessionFile }, { handleConversationResume }, { decodeDoorResponse }] = await Promise.all([
    import('../../../lib/overdeck/conversation-message.js'),
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  return { handleConversationMessage, resolveSessionFile, handleConversationResume, decodeDoorResponse };
}
