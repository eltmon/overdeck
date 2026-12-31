/**
 * PAN-6034: the message route's attachment stage as a leaf module — the
 * per-message path limit, the vision partition and the harness transform.
 * `conversation-message.ts` re-exports these; the create handler's
 * first-message composer (`conversation-first-message.ts`) imports them here
 * so it does not import the message module (which imports the runtime).
 */
import { extname } from 'node:path';

import { attachmentMention } from '@overdeck/contracts';

import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import { IMAGE_ATTACHMENT_EXTENSIONS } from './attachment-extensions.js';

export const MAX_ATTACHMENT_PATHS_PER_MESSAGE = 64;

export function isImageAttachmentPath(path: string): boolean {
  return IMAGE_ATTACHMENT_EXTENSIONS.includes(extname(path).toLowerCase() as typeof IMAGE_ATTACHMENT_EXTENSIONS[number]);
}

export function transformMessageForHarness(message: string, harness: RuntimeName, attachmentPaths: string[]): string {
  if (getHarnessBehavior(harness).capabilities.attachmentDelivery === 'native') return message;
  if (attachmentPaths.length === 0) return message;

  let userText = message;
  for (const path of attachmentPaths) {
    userText = userText.split(attachmentMention(path)).join('');
  }
  userText = userText.trim();
  const attachments = attachmentPaths.map((path) => `- ${path}`).join('\n');
  if (!userText) {
    return `Use the Read tool to inspect these attached files, then describe what you see:\n${attachments}`;
  }
  return `Use the Read tool to inspect these attached files:\n${attachments}\n\nMessage:\n${userText}`;
}

export function partitionAttachmentsForModel(
  message: string,
  attachmentPaths: string[],
  supportsImages: boolean,
): { outboundMessage: string; effectiveAttachmentPaths: string[]; droppedImageCount: number } {
  if (attachmentPaths.length === 0 || supportsImages) {
    return { outboundMessage: message, effectiveAttachmentPaths: attachmentPaths, droppedImageCount: 0 };
  }

  const imagePaths = attachmentPaths.filter((p) => isImageAttachmentPath(p));
  const nonImagePaths = attachmentPaths.filter((p) => !isImageAttachmentPath(p));

  let outboundMessage = message;
  for (const p of imagePaths) {
    outboundMessage = outboundMessage.split(attachmentMention(p)).join('');
  }
  outboundMessage = outboundMessage.trim();

  return {
    outboundMessage,
    effectiveAttachmentPaths: nonImagePaths,
    droppedImageCount: imagePaths.length,
  };
}
