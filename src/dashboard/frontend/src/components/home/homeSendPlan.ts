/**
 * PAN-6034 (WI-14): what Home does on send — the PRD's "Message kind × route
 * × send mode" table as one pure function. The component only carries the
 * plan out: it shows a refusal, writes a terminal hand-off, or posts the
 * create body and then navigates, hands off a /pan command, or schedules.
 *
 * Order: the terminal route always takes the raw text (attachments are left
 * out, FR-4), so uploads never hold it back; empty text with nothing attached
 * does nothing; a conversation-only command refuses on the other routes
 * (FR-16); a /pan command never carries attachments, uploaded or not (FR-17);
 * then unfinished or failed uploads hand over to the caller's upload wait
 * (PAN-7160). A /pan command is handed to the new conversation's composer
 * (FR-2), never with a schedule (FR-20); talk discusses the text, so a /pan text is discussed, not
 * run. "When the limit resets" applies to the conversation and talk routes of
 * a harness that can schedule (FR-13, FR-14); codex and terminal send now.
 */
import { getHarnessBehavior, harnessSupportsScheduledMessages } from '@overdeck/contracts';
import type { Harness } from '../chat/ModelPicker';
import { isConversationOnlyCommand, isPortableComposerCommand } from '../../lib/composerCommandText';
import { seedDiscussPrompt, type HomeRouteId } from './homeComposerIntents';
import { rewriteSkillMentions } from './homeSkills';

export type HomeSendMode = 'normally' | 'when_limit_resets';

export interface HomeSendInput {
  route: HomeRouteId;
  /** The editor text, untrimmed. */
  text: string;
  sendMode: HomeSendMode;
  /** Server paths of the finished draft uploads. */
  uploaded: readonly string[];
  uploading: number;
  failed: number;
  /** The selected harness; undefined means Claude Code, the editor's default. */
  harness: Harness | undefined;
  /** Skills picked from a menu in this draft. */
  picked: readonly string[];
  draftId: string;
}

/** The fields of `POST /api/conversations` the plan decides; the caller adds model, effort and project. */
export interface HomeCreateBody {
  message?: string;
  harness?: Harness;
  draftId?: string;
  attachments?: string[];
  deliverFirstMessage?: false;
}

export type HomeSendPlan =
  | { kind: 'refuse'; error: string }
  /** Some attachments are not uploaded: the caller runs `uploadsBeforeSend`, then plans again. */
  | { kind: 'uploads' }
  | { kind: 'noop' }
  | { kind: 'terminal'; text: string }
  | { kind: 'create'; body: HomeCreateBody; then: 'navigate' }
  | { kind: 'create'; body: HomeCreateBody; then: 'handoff-command'; command: string }
  | { kind: 'create'; body: HomeCreateBody; then: 'schedule'; scheduleText: string };

export const COMMAND_WITH_ATTACHMENTS_ERROR = "A /pan command can't carry attachments. Remove them, or send a message instead.";
export const COMMAND_NOT_SCHEDULABLE_ERROR = "/pan commands can't be scheduled";

/** FR-16: "<command> works only inside a conversation that is already open." */
export function conversationOnlyCommandError(text: string): string {
  const [first = '', second = ''] = text.trim().split(/\s+/);
  const command = first.toLowerCase() === '/pan' && second ? `${first} ${second}` : first;
  return `${command} works only inside a conversation that is already open.`;
}

export function planHomeSend(input: HomeSendInput): HomeSendPlan {
  const { route, sendMode, uploaded, uploading, failed, harness, picked, draftId } = input;
  const text = input.text.trim();
  const hasAttachments = uploaded.length + uploading + failed > 0;
  if (route === 'terminal') return text ? { kind: 'terminal', text } : { kind: 'noop' };
  if (!text && (!hasAttachments || route === 'talk')) return { kind: 'noop' };

  if (isConversationOnlyCommand(text)) return { kind: 'refuse', error: conversationOnlyCommandError(text) };
  const isCommand = isPortableComposerCommand(text) && route !== 'talk';
  if (isCommand && hasAttachments) return { kind: 'refuse', error: COMMAND_WITH_ATTACHMENTS_ERROR };
  if (uploading > 0 || failed > 0) return { kind: 'uploads' };

  const selectedHarness: Harness = harness ?? 'claude-code';
  const targetHarness: Harness = route === 'codex' ? 'codex' : selectedHarness;
  const schedule = sendMode === 'when_limit_resets' && route !== 'codex' && harnessSupportsScheduledMessages(selectedHarness);
  const body = (message: string | undefined): HomeCreateBody => ({
    ...(message !== undefined ? { message } : {}),
    ...(route === 'codex' ? { harness: 'codex' as Harness } : harness ? { harness } : {}),
    ...(hasAttachments ? { draftId, attachments: [...uploaded] } : {}),
  });

  if (isCommand) {
    if (schedule) return { kind: 'refuse', error: COMMAND_NOT_SCHEDULABLE_ERROR };
    return { kind: 'create', body: body(undefined), then: 'handoff-command', command: text };
  }

  const rewritten = rewriteSkillMentions(text, picked, getHarnessBehavior(targetHarness).capabilities.skillInvocation);
  const message = route === 'talk' ? seedDiscussPrompt(rewritten) : rewritten;
  if (schedule) {
    return { kind: 'create', body: { ...body(undefined), deliverFirstMessage: false }, then: 'schedule', scheduleText: message };
  }
  return { kind: 'create', body: body(message), then: 'navigate' };
}
