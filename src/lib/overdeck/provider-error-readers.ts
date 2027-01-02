/**
 * The provider error that ended the last turn of a conversation, by its transcript: one reader for the list of
 * conversations and for a single one (PAN-8319).
 */
import { stat } from 'node:fs/promises';
import type { HarnessTranscriptKind } from '@overdeck/contracts';

import { getNativeCodexAuthPath } from '../codex-auth.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { readAcpConversationProviderError } from './acp-usage-limit.js';
import { readCodexConversationProviderError } from './codex-provider-error.js';
import { readConversationProviderError, type ConversationProviderError } from './conversation-provider-error.js';

type Harness = Parameters<typeof getHarnessBehavior>[0];

/** Use one for all rows of a page: it reads the time of the Codex sign-in once, and only when a row needs it. */
export function createProviderErrorReader(): (harness: Harness, transcript: string) => Promise<ConversationProviderError | null> {
  let nativeAuthMtimeP: Promise<number | null> | undefined;
  // PAN-5633: one stat of ~/.codex/auth.json per page.
  const nativeAuthMtime = () => (nativeAuthMtimeP ??= stat(getNativeCodexAuthPath()).then((s) => s.mtimeMs, () => null));
  // The transcript kinds whose last turn can carry a provider error, and how to read it.
  const readers: Partial<Record<HarnessTranscriptKind, (path: string) => Promise<ConversationProviderError | null>>> = {
    'claude-jsonl': readConversationProviderError,
    'codex-rollout-jsonl': async (path) => readCodexConversationProviderError(path, await nativeAuthMtime()),
    'acp-jsonl': readAcpConversationProviderError, // PAN-6057
  };
  return async (harness, transcript) => (await readers[getHarnessBehavior(harness).transcriptKind]?.(transcript)) ?? null;
}
