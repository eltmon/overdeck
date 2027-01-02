/**
 * The start driver (PAN-8169, `src/lib/overdeck/kept-start-driver.ts`) with this server's
 * dependencies. It shares the setup installer with the install routes, so a message that is sent
 * during the boot install joins the running job.
 *
 * Every dashboard starts the conversations that are created or resumed through it. Only the primary
 * takes over what an earlier process left, because a peer shares the primary's database.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { deliverAgentMessage } from '../../../lib/agents.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { checkCodingAgents } from '../../../lib/coding-agent-readiness.js';
import { modelSupportsImages } from '../../../lib/model-capabilities.js';
import { partitionAttachmentsForModel, transformMessageForHarness } from '../../../lib/overdeck/conversation-attachment-stage.js';
import { conversationHarnessAlive } from '../../../lib/overdeck/conversation-liveness.js';
import { conversationStateDir } from '../../../lib/overdeck/conversation-pane-role.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { handleConversationResume, startConversationRuntime, stopConversationRuntime } from '../../../lib/overdeck/conversation-runtime.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { createKeptStartDriver, type KeptStartDriver, type StartAccountAnswer } from '../../../lib/overdeck/kept-start-driver.js';
import { readKeptStartEvidence } from '../../../lib/overdeck/kept-start-evidence.js';
import { onKeptStartWake } from '../../../lib/overdeck/kept-start.js';
import { deliverScheduledHeadNow } from '../../../lib/overdeck/scheduled-message-delivery.js';
import {
  ACCOUNT_HARNESSES,
  accountFacts,
  accountOfProgram,
  decideStartAccount,
  offeredAccounts,
  readChosenAccount,
  startProgramFor,
} from '../../../lib/overdeck/start-account.js';
import { hostStartReadinessDeps } from '../../../lib/overdeck/start-readiness.js';
import { rewriteTypedSkill } from '../../../lib/overdeck/typed-skill-invocation.js';
import { isShutdownDrainingSync } from '../../../lib/shutdown/drain-record.js';
import { withFileLock } from '../../../lib/vault/file-lock.js';
import { getEventStore } from '../event-store.js';
import { extractConversationAttachmentPaths, hasConversationAttachment } from './conversation-attachments.js';
import { wakePageStatus } from './page-status-wake.js';
import { sharedSetupInstaller } from './setup-installs.js';
import { downloadViewerAfterStart } from './viewer-download.js';

/**
 * What the message door does to a text before it pastes it: files and pictures, then a leading
 * `/skill`. A first message that Home already prepared comes out unchanged.
 */
export async function prepareKeptText(conv: LegacyConversation, text: string): Promise<string> {
  const harness = conv.harness ?? 'claude-code';
  const paths = extractConversationAttachmentPaths(text);
  const owned = await Promise.all(paths.map((path) => hasConversationAttachment(conv.name, path)));
  const { outboundMessage, effectiveAttachmentPaths } = partitionAttachmentsForModel(
    text, paths.filter((_, index) => owned[index]), modelSupportsImages(conv.model ?? ''),
  );
  // Only pictures, and the model reads none: the paths are better than an empty message.
  if (!outboundMessage && effectiveAttachmentPaths.length === 0) return text;
  const inSkillForm = await rewriteTypedSkill(outboundMessage, harness, { conversationName: conv.name });
  return transformMessageForHarness(inSkillForm, harness, effectiveAttachmentPaths);
}

/** PAN-8316: the account of a message from the simple view, or that a person has to say it. */
async function answerStartAccount(conv: LegacyConversation): Promise<StartAccountAnswer> {
  const { agents } = await checkCodingAgents({ force: true, only: ACCOUNT_HARNESSES });
  const decision = decideStartAccount({
    rowAccount: accountOfProgram(conv.harness, conv.model),
    chosen: readChosenAccount(),
    facts: accountFacts(agents),
    offered: offeredAccounts(agents, sharedSetupInstaller().report().targets),
  });
  if (decision.kind === 'ask') return decision;
  return { kind: 'go', program: decision.kind === 'use' ? startProgramFor(decision.account, conv) : null };
}

/** Herdr may take 60 s to detect the agent, and a lock that looks abandoned before that would let a second start in. */
const PANE_LOCK = { staleMs: 75_000, timeoutMs: 90_000, retryMs: 100, maxAttempts: Infinity, label: 'conversation start' };

function hostDriver(): KeptStartDriver {
  return createKeptStartDriver({
    readiness: hostStartReadinessDeps(sharedSetupInstaller()),
    startAccount: answerStartAccount,
    startRuntime: startConversationRuntime,
    deliver: deliverAgentMessage,
    stopRuntime: (conv) => stopConversationRuntime(conv, conv.name),
    sessionAlive: (conv) => conversationHarnessAlive(conv.tmuxSession),
    launchedBefore: (conv) => existsSync(join(conversationStateDir(conv.tmuxSession), 'launcher.sh')),
    readEvidence: readKeptStartEvidence,
    prepareText: prepareKeptText,
    deliverNext: (name) => deliverScheduledHeadNow(name),
    resume: (name, resumeCause) => handleConversationResume(name, {}, { resolveSessionFile, resumeCause }),
    withPaneLock: (conv, run) => withFileLock(join(conversationStateDir(conv.tmuxSession), 'pane.lock'), run, PANE_LOCK),
    newSessionId: randomUUID,
    isDraining: isShutdownDrainingSync,
    notify: (name) => {
      getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: name } });
      wakePageStatus('waitingStart');
    },
    started: downloadViewerAfterStart,
    now: Date.now,
  });
}

let running: { driver: KeptStartDriver; unsubscribe: () => void } | null = null;

export function startKeptStartService(options: { driver?: KeptStartDriver; isPeer?: boolean } = {}): void {
  if (running) return;
  const driver = options.driver ?? hostDriver();
  running = { driver, unsubscribe: onKeptStartWake(driver.wake) };
  if (options.isPeer ?? isPeerDashboardProcess()) return;
  try {
    driver.start();
  } catch (error) {
    console.warn('[kept-start] waiting conversations not read at start:', error);
  }
}

export function stopKeptStartService(): void {
  running?.unsubscribe();
  running?.driver.stop();
  running = null;
}
