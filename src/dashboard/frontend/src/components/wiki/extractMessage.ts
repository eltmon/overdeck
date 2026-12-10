/**
 * extractMessage / projectKeyOfWikiRoot — the message the wiki Extract
 * control sends, and which project a wiki root belongs to (PAN-6405 WI-3).
 */

import { getHarnessBehavior } from '@overdeck/contracts';
import { skillMentionInsert } from '../chat/composerTriggers';

/** '/okf extract "Title"' or '$okf extract "Title"'; null when the harness cannot be told to run a skill. */
export function extractMessage(title: string, harness: string | null | undefined): string | null {
  // A conversation with no recorded harness runs Claude Code (resolveAllowedHarness, conversation-runtime.ts line 224).
  const form = getHarnessBehavior((harness ?? 'claude-code') as Parameters<typeof getHarnessBehavior>[0]).capabilities.skillMention;
  if (!form) return null;
  return `${skillMentionInsert('okf', form).trimEnd()} extract ${JSON.stringify(title)}`;
}

/** 'project:<k>' or 'knowledge:<k>' → k; anything else → null. */
export function projectKeyOfWikiRoot(rootId: string): string | null {
  const match = /^(?:project|knowledge):(.+)$/.exec(rootId);
  return match ? match[1]! : null;
}
