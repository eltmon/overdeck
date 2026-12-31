/**
 * PAN-6034 (WI-3): the first message of `POST /api/conversations` when Home
 * sends draft attachments. `prepareFirstMessage` validates the request's
 * `draftId`, `attachments` and `deliverFirstMessage` fields before any row
 * exists, composes the message the way the conversation composer does
 * (`@<path>` lines, then the text) and applies the message route's attachment
 * stage (vision partition, then the harness transform). The first message
 * itself is still delivered raw by `startConversationRuntime` (D-3).
 *
 * `moveDraft` renames `conversation-attachments/draft-<draftId>/` to the new
 * conversation's folder, so every path the agent sees is inside its own
 * conversation's folder (D-2); draft paths named in the text are rewritten to
 * match (PAN-6041). The caller runs it after validation and before
 * `createConversation`.
 *
 * The attachment stage comes from its leaf module, never the message module,
 * which imports the runtime.
 */
import { rename } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { attachmentMention } from '@overdeck/contracts';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import {
  getConversationAttachmentDir,
  hasConversationAttachment,
} from '../../dashboard/server/services/conversation-attachments.js';
import { modelSupportsImages } from '../model-capabilities.js';
import { forwardSlashes } from '../projects/path-containment.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { ConversationSkillScopeQuery } from '../skill-overrides/conversation-scope.js';
import {
  MAX_ATTACHMENT_PATHS_PER_MESSAGE,
  partitionAttachmentsForModel,
  transformMessageForHarness,
} from './conversation-attachment-stage.js';
import { draftAttachmentDirName, isValidDraftId } from './conversation-drafts.js';
import { rewriteTypedSkill } from './typed-skill-invocation.js';

export interface FirstMessageInput {
  readonly body: Record<string, unknown>;
  readonly conversationName: string;
  readonly harness: RuntimeName;
  readonly model: string | undefined;
  /** PAN-7868: where the new conversation's skills resolve; absent = a typed `/<skill>` stays as typed. */
  readonly skillScope?: ConversationSkillScopeQuery;
}

export type FirstMessage =
  | {
      readonly ok: true;
      /** What `startConversationRuntime` delivers; empty delivers nothing. */
      readonly message: string;
      /** The user's text only, never the `@` lines: the title and AI-title seed. */
      readonly titleText: string;
      /** Moves the draft folder into the conversation's folder and returns the moved paths. */
      readonly moveDraft: (() => Promise<string[]>) | null;
      /** How many pictures the model cannot read; they are not in `message` (PAN-7891). */
      readonly imagesDropped?: number;
    }
  | { readonly ok: false; readonly response: ReturnType<typeof jsonResponse> };

function refuse(status: number, error: string): FirstMessage {
  return { ok: false, response: jsonResponse({ error }, { status }) };
}

export async function prepareFirstMessage(input: FirstMessageInput): Promise<FirstMessage> {
  const { body, conversationName, harness, model, skillScope } = input;
  const inSkillForm = async (message: string) => skillScope ? rewriteTypedSkill(message, harness, skillScope) : message;
  const text = typeof body['message'] === 'string' ? body['message'].trim() : '';
  const deliverFirstMessage = body['deliverFirstMessage'] !== false;
  if (!deliverFirstMessage && text) return refuse(400, 'message must be empty when deliverFirstMessage is false');

  const attachments = body['attachments'];
  if (attachments === undefined || (Array.isArray(attachments) && attachments.length === 0)) {
    return { ok: true, message: await inSkillForm(text), titleText: text, moveDraft: null };
  }
  if (!Array.isArray(attachments) || !attachments.every((path): path is string => typeof path === 'string')) {
    return refuse(400, 'attachments must be an array of paths');
  }
  const draftId = body['draftId'];
  if (!isValidDraftId(draftId)) return refuse(400, 'Invalid draftId');
  if (attachments.length > MAX_ATTACHMENT_PATHS_PER_MESSAGE) {
    return refuse(400, `Message contains too many attachment references (maximum ${MAX_ATTACHMENT_PATHS_PER_MESSAGE})`);
  }
  const draftDirName = draftAttachmentDirName(draftId);
  const owned = await Promise.all(attachments.map((path) => hasConversationAttachment(draftDirName, path)));
  if (owned.includes(false)) return refuse(400, 'One or more attached files are unavailable');

  // Uploads are flat files in the draft folder, so each keeps its basename after the move.
  const conversationDir = getConversationAttachmentDir(conversationName);
  const movedPaths = attachments.map((path) => forwardSlashes(join(conversationDir, basename(path))));
  // PAN-6041: text that names a draft file by path (the browser notes envelope lists each
  // screenshot) must point where the move puts it, so a model without image input can read it.
  const movedText = text.split(`${forwardSlashes(getConversationAttachmentDir(draftDirName))}/`)
    .join(`${forwardSlashes(conversationDir)}/`);
  const moveDraft = async (): Promise<string[]> => {
    await rename(getConversationAttachmentDir(draftDirName), conversationDir);
    return movedPaths;
  };
  if (!deliverFirstMessage) return { ok: true, message: '', titleText: '', moveDraft };

  const composed = [movedPaths.map(attachmentMention).join('\n'), movedText].filter(Boolean).join('\n');
  const partition = partitionAttachmentsForModel(composed, movedPaths, modelSupportsImages(model ?? ''));
  if (partition.droppedImageCount > 0 && !partition.outboundMessage && partition.effectiveAttachmentPaths.length === 0) {
    return refuse(422, `${model ?? 'This model'} can't read images. Switch to a vision-capable model to send images.`);
  }
  return {
    ok: true,
    message: transformMessageForHarness(await inSkillForm(partition.outboundMessage), harness, partition.effectiveAttachmentPaths),
    titleText: text,
    moveDraft,
    imagesDropped: partition.droppedImageCount,
  };
}
