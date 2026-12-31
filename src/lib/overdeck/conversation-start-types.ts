/** What starting a conversation takes: a module of its own, so the setup wait needs no runtime import (PAN-8132). */
import type { deliverAgentMessage } from '../agents.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { recordFirstMessageDelivery } from './conversation-first-message-delivery.js';
import type { ConversationLaunchContext } from './conversation-launch-context.js';
import type { LegacyConversation as Conversation } from './conversations.js';

export interface StartConversationRuntimeInput {
  conv: Conversation;
  tmuxSession: string;
  cwd: string;
  claudeSessionId: string;
  model?: string;
  effort?: string;
  issueId?: string;
  harness: RuntimeName;
  launchContext: ConversationLaunchContext;
  /** Initial prompt; empty sends nothing (kimi-code context rule unchanged). */
  message: string;
}

/** Test seam only: production callers use the module defaults (PAN-4223 WI-2). */
export interface StartConversationRuntimeDeps {
  spawn?: (
    tmuxSession: string, cwd: string, claudeSessionId: string, model?: string, effort?: string, issueId?: string,
    resume?: boolean, harness?: RuntimeName, plainFork?: boolean, launch?: ConversationLaunchContext,
  ) => Promise<void>;
  waitReady?: (tmuxSession: string, harness: RuntimeName, mode: 'spawn' | 'respawn') => Promise<void>;
  deliver?: typeof deliverAgentMessage;
  stop?: (conv: Conversation, name: string) => Promise<void>;
  captureTurnBegin?: (conv: { tmuxSession: string; cwd: string }) => Promise<unknown>;
  recordFirstMessage?: typeof recordFirstMessageDelivery;
}

/** `startConversationRuntime`, passed in so that nobody has to import the runtime for it. Never rejects. */
export type StartConversation = (input: StartConversationRuntimeInput) => Promise<void>;
