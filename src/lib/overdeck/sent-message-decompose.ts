/**
 * PAN-5852 D-19: split a sent conversation message back into the prompt the operator
 * typed and the attachments they uploaded, so Edit from here can return both to the
 * composer. Pure.
 *
 * It inverts the two forms a message can take on the way to the agent:
 *  - the composer's prefix: one attachment line per upload, then the composed
 *    prompt (ComposerFooter: `[attachmentPrefix, prompt].filter(Boolean).join('\n')`);
 *  - the inline-paths rewrite (`transformMessageForHarness`), with and without text.
 *
 * Only paths directly inside the conversation's attachment directory count as
 * attachments, so text that merely looks like a path stays in the prompt. A citation
 * block stays in the prompt as plain text.
 */
import { attachmentMentionPaths, isAttachmentLine } from '@overdeck/contracts';

import { relativeInside } from '../projects/path-containment.js';

const INLINE_WITH_TEXT = 'Use the Read tool to inspect these attached files:\n';
const INLINE_WITHOUT_TEXT = 'Use the Read tool to inspect these attached files, then describe what you see:\n';
const INLINE_MESSAGE_MARKER = '\n\nMessage:\n';

export interface DecomposedMessage {
  prompt: string;
  attachmentPaths: string[];
}

/** A file directly in the folder, written without `..`. */
function isAttachmentPath(path: string, attachmentsDir: string, platform: NodeJS.Platform): boolean {
  const file = relativeInside(attachmentsDir, path, platform);
  return Boolean(file) && !file!.includes('/') && !path.split(/[\\/]/).includes('..');
}

/** `- <path>` lines that are all attachment paths, or null. */
function inlineList(block: string, attachmentsDir: string, platform: NodeJS.Platform): string[] | null {
  const lines = block.split('\n');
  if (lines.length === 0) return null;
  const paths: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('- ')) return null;
    const path = line.slice(2);
    if (!isAttachmentPath(path, attachmentsDir, platform)) return null;
    paths.push(path);
  }
  return paths;
}

function decomposeInline(text: string, attachmentsDir: string, platform: NodeJS.Platform): DecomposedMessage | null {
  if (text.startsWith(INLINE_WITHOUT_TEXT)) {
    const paths = inlineList(text.slice(INLINE_WITHOUT_TEXT.length).replace(/\n+$/, ''), attachmentsDir, platform);
    return paths ? { prompt: '', attachmentPaths: paths } : null;
  }
  if (text.startsWith(INLINE_WITH_TEXT)) {
    const rest = text.slice(INLINE_WITH_TEXT.length);
    const marker = rest.indexOf(INLINE_MESSAGE_MARKER);
    if (marker < 0) return null;
    const paths = inlineList(rest.slice(0, marker), attachmentsDir, platform);
    return paths ? { prompt: rest.slice(marker + INLINE_MESSAGE_MARKER.length), attachmentPaths: paths } : null;
  }
  return null;
}

export function decomposeSentMessage(
  text: string,
  attachmentsDir: string,
  platform: NodeJS.Platform = process.platform,
): DecomposedMessage {
  const inline = decomposeInline(text, attachmentsDir, platform);
  if (inline) return inline;

  const lines = text.split('\n');
  const attachmentPaths: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const path = isAttachmentLine(line) ? attachmentMentionPaths(line)[0] : undefined;
    if (path === undefined || !isAttachmentPath(path, attachmentsDir, platform)) break;
    attachmentPaths.push(path);
    index += 1;
  }
  return { prompt: lines.slice(index).join('\n'), attachmentPaths };
}
