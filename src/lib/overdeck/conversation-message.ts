import { randomUUID } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';

import { Option } from 'effect';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { compactConversationNative, shouldInterceptManualCompact } from '../../dashboard/server/services/conversation-compaction.js';
import { watchForEatenConversationMessage } from '../../dashboard/server/services/conversation-eaten-message-watcher.js';
import { modelSupportsImages } from '../model-capabilities.js';
import { forwardSlashes, relativeInside } from '../projects/path-containment.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { waitForManagedKimiSessionId } from '../runtimes/kimi-context-envelope.js';
import type { RuntimeName } from '../runtimes/types.js';
import { captureTranscriptUserRecordSnapshot } from '../transcript-landing.js';
import { deliverAgentMessage, injectPiConversationMemory } from '../agents.js';
import { getPendingQuestions } from '../agent-enrichment.js';
import { noteOperatorAnswer } from '../push/operator-answers.js';
import { noteGivenAnswer } from '../given-answers.js';
import type { DeliverAgentMessageOptions, DeliveryResult } from '../agents/delivery.js';
import { originOfSender, withMessageOrigin, type MessageOrigin } from '../agents/message-origin.js';
import { ensureMainInputTarget, type EnsureMainResult } from '../agents/input-target.js';
import { refusedBeforeTyping } from '../terminal-backends/agent-pane-io.js';
import { isOperatorSender, senderRefusalOf } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';
import { conversationPendingPermission, type PendingPermission } from './conversation-permission.js';
import { conversationWriteRefusal } from './conversation-release.js';
import { keepMessageForStart } from './kept-start.js';
import { shutdownDrainingRefusal } from '../shutdown/refusal.js';
import {
  ComposerCommandConfirmationError,
  composerCommandConfirmationFromBody,
} from '../composer-commands/confirmations.js';
import { ComposerCommandParseError } from '../composer-commands/parser.js';
import {
  ComposerCommandRefusedError,
  composerCommandResultHttpStatus,
  handleComposerCommandMessage,
  isComposerCommandMessage,
  type ComposerCommandAuthorizer,
} from '../composer-commands/router.js';
import {
  extractConversationAttachmentPaths,
  ensureConversationAttachmentDir,
  getConversationAttachmentsRoot,
  hasConversationAttachment,
  isManagedConversationAttachmentPath,
  removeConversationAttachment,
} from '../../dashboard/server/services/conversation-attachments.js';
import {
  cancelledBeforeDeliveryResponse,
  OPEN_DELIVERY_GATE,
  type ConversationDeliveryGate,
} from '../../dashboard/server/services/conversation-message-receipts.js';
import {
  getConversationByName,
  setConversationClaudeSessionId,
  updateConversationTitle,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { derivePromptTitle } from '../conversations/transcript-summary.js';
import { captureRewindSnapshot, isRewindSnapshotTarget, parseRewindSnapshotId, pruneRewindSnapshots } from '../conversations/rewind-snapshots.js';
import { captureTurnSnapshot, noteTurnBegin } from '../conversations/turn-snapshots.js';
import { isRewinding } from '../conversations/rewind-lock.js';
import { ensureOnCurrentClaudeAccount } from '../claude-account-use.js';
import { ALLOWED_ATTACHMENT_EXTENSIONS, IMAGE_ATTACHMENT_EXTENSIONS } from './attachment-extensions.js';
import { draftAttachmentDirName, isValidDraftId } from './conversation-drafts.js';
import { rewriteTypedSkill } from './typed-skill-invocation.js';
import {
  isImageAttachmentPath,
  MAX_ATTACHMENT_PATHS_PER_MESSAGE,
  partitionAttachmentsForModel,
  transformMessageForHarness,
} from './conversation-attachment-stage.js';
import {
  deliverConversationViaControlChannel,
  isPiControlChannelHarness,
  pickDeliverAs,
  resolveConversationDeliveryMethod,
} from './conversation-delivery.js';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 50_000;
const ATTACHMENT_CHECK_BATCH_SIZE = 8;
const MAX_FILENAME_LENGTH = 255;
const UPLOAD_READ_TIMEOUT_MS = 10_000;
const UPLOAD_RATE_LIMIT_WINDOW_MS = 60_000;
const UPLOAD_RATE_LIMIT_MAX = 10;
const UPLOAD_RATE_LIMIT_MAP_MAX = 1_000;
const uploadRateLimit = new Map<string, { count: number; resetAt: number }>();
let lastRateLimitPruneAt = 0;

function isLoopbackAddress(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function resolveConversationUploadClientIp(
  remoteAddressOption: Option.Option<string>,
  forwardedFor: string | undefined,
): string {
  const remoteAddress = Option.getOrElse(remoteAddressOption, () => 'unknown');
  // Only trust X-Forwarded-From when the direct connection comes from a
  // loopback address (i.e. we are behind a local reverse proxy). Otherwise
  // a client can spoof any IP and bypass rate-limiting.
  if (isLoopbackAddress(remoteAddress) && forwardedFor) {
    return forwardedFor.split(',')[0].trim();
  }
  return remoteAddress;
}

const ALLOWED_UPLOAD_MIME_TYPES = new Map<string, string>([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

// PAN-5852: the lists live in a leaf so the attachment GET route's resolver can read them without a cycle.
export { ALLOWED_ATTACHMENT_EXTENSIONS, IMAGE_ATTACHMENT_EXTENSIONS };
// PAN-6034: the attachment stage lives in a leaf so the create handler can compose a first message without a cycle.
export { isImageAttachmentPath, MAX_ATTACHMENT_PATHS_PER_MESSAGE, partitionAttachmentsForModel, transformMessageForHarness };

export interface UploadValidationError {
  error: string;
  status: number;
}

function validateImageMagicBytes(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'image/png':
      return bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
    case 'image/jpeg':
      return bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
    case 'image/gif':
      return bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38;
    case 'image/webp':
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
      );
    default:
      return false;
  }
}

export function validateUploadPayload(filename: string, mimeType: string, bytes: Buffer): UploadValidationError | null {
  // Enforce basename policy before MIME magic-byte checks so a file named
  // `.env` or `Makefile` cannot masquerade as an image/PDF by mimeType alone.
  if (filename.startsWith('.')) {
    return { error: 'Dotfiles are not supported', status: 400 };
  }
  const ext = extname(filename).toLowerCase();
  if (ext === '') {
    return { error: 'Extensionless files are not supported', status: 400 };
  }

  if (ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    if (!validateImageMagicBytes(bytes, mimeType)) {
      return { error: 'File content does not match declared MIME type', status: 400 };
    }
    return null;
  }

  // Unsupported image MIME types keep the legacy error shape for backwards compatibility.
  if (mimeType.startsWith('image/')) {
    return { error: `Unsupported mimeType: ${mimeType}`, status: 400 };
  }

  if (ext === '.pdf') {
    if (
      bytes.length >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    ) {
      return null;
    }
    return { error: 'File content does not match declared file type', status: 400 };
  }

  if (ALLOWED_ATTACHMENT_EXTENSIONS.includes(ext as typeof ALLOWED_ATTACHMENT_EXTENSIONS[number])) {
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      decoder.decode(bytes);
      if (bytes.includes(0)) {
        return { error: 'File content does not match declared file type', status: 400 };
      }
      return null;
    } catch {
      return { error: 'File content does not match declared file type', status: 400 };
    }
  }

  return { error: `Unsupported file type: ${ext || mimeType}`, status: 400 };
}

function sanitizeUploadBasename(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return cleaned.slice(0, 48) || 'file';
}

export interface ConversationMessageDependencies {
  resolveSessionFile(conv: Conversation): Promise<string | null>;
  generateAiTitle(name: string, message: string): Promise<void>;
  shouldInterceptManualCompact?(message: string): boolean;
  transformMessageForHarness?(message: string, harness: RuntimeName, attachmentPaths: string[]): string;
  /** PAN-7868: a leading `/<skill>` in the harness's own form; default is the shared conversion. */
  rewriteTypedSkill?: typeof rewriteTypedSkill;
  /** PAN-4268: move Claude Code's input to the main agent before pasting. */
  ensureMainInputTarget?: (agentId: string) => Promise<EnsureMainResult>;
  /** PAN-4278: the permission prompt check that runs before ensure-main. */
  conversationPendingPermission?: (conv: Conversation) => Promise<PendingPermission | null>;
  /** PAN-4278: injectable for tests; the route inspects its DeliveryResult. */
  deliverAgentMessage?: typeof deliverAgentMessage;
  /** PAN-5237: the receipt's cancel gate; absent = always deliver. */
  deliveryGate?: ConversationDeliveryGate;
  /** PAN-6231: the HTTP route's decision on composer commands; absent = the sender runs none. */
  authorizeComposerCommand?: ComposerCommandAuthorizer;
  /** PAN-6286: who the HTTP request's credential speaks for; absent = Overdeck's own delivery. */
  sender?: PromptSender;
  /** PAN-7204: who wrote the text, when there is no `sender`; absent = Overdeck itself. */
  origin?: MessageOrigin;
  /** PAN-6360: move a conversation refused for the old Claude account before the message; default is the shared seam. */
  ensureOnCurrentClaudeAccount?: typeof ensureOnCurrentClaudeAccount;
}

export function safeUploadExtension(filename: string, mimeType: string): string {
  const mimeExtension = ALLOWED_UPLOAD_MIME_TYPES.get(mimeType);
  const originalExtension = extname(filename).toLowerCase();
  if (mimeExtension) {
    return originalExtension === mimeExtension ? originalExtension : mimeExtension;
  }
  if (ALLOWED_ATTACHMENT_EXTENSIONS.includes(originalExtension as typeof ALLOWED_ATTACHMENT_EXTENSIONS[number])) {
    return originalExtension;
  }
  return '';
}

export async function handleConversationImageUpload(
  name: string,
  filename: string,
  bytes: Buffer,
  mimeType: string,
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  return storeAttachmentUpload(name, filename, bytes, mimeType);
}

/**
 * PAN-6034: validate one upload and write it into the attachment folder
 * `dirName` (a conversation name or a draft's `draft-<id>`). Returns `{ path }`
 * or the validation error the conversation upload route has always returned.
 */
export async function storeAttachmentUpload(
  dirName: string,
  filename: string,
  bytes: Buffer,
  mimeType: string,
): Promise<ReturnType<typeof jsonResponse>> {
  if (!filename || !mimeType) {
    return jsonResponse({ error: 'filename and mimeType are required' }, { status: 400 });
  }
  if (filename.length > MAX_FILENAME_LENGTH) {
    return jsonResponse({ error: `filename exceeds maximum length of ${MAX_FILENAME_LENGTH} characters` }, { status: 400 });
  }
  if (bytes.length === 0) return jsonResponse({ error: 'Payload is empty' }, { status: 400 });
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return jsonResponse({ error: `Payload exceeds maximum size of ${MAX_UPLOAD_BYTES} bytes` }, { status: 400 });
  }

  const validation = validateUploadPayload(filename, mimeType, bytes);
  if (validation) {
    return jsonResponse({ error: validation.error }, { status: validation.status });
  }

  const extension = safeUploadExtension(filename, mimeType);
  if (!extension) {
    return jsonResponse({ error: `Unsupported file type: ${extname(filename).toLowerCase() || mimeType}` }, { status: 400 });
  }
  const attachmentDir = await ensureConversationAttachmentDir(dirName);
  let resolvedDir: string;
  let attachmentsRoot: string;
  try {
    resolvedDir = await realpath(attachmentDir);
    attachmentsRoot = await realpath(getConversationAttachmentsRoot());
  } catch (err) {
    console.error('[conversations] Failed to resolve attachment path:', err);
    return jsonResponse({ error: 'Attachment directory is misconfigured' }, { status: 500 });
  }
  if (!relativeInside(attachmentsRoot, resolvedDir)) {
    return jsonResponse({ error: 'Invalid attachment path' }, { status: 500 });
  }

  let fileName: string;
  if (ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    fileName = `${randomUUID()}${extension}`;
  } else {
    const base = basename(filename, extension);
    const sanitized = sanitizeUploadBasename(base);
    fileName = `${randomUUID()}-${sanitized}${extension}`;
  }
  const path = join(resolvedDir, fileName);
  const tmpPath = `${path}.tmp`;
  try {
    await writeFile(tmpPath, bytes);
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return jsonResponse({ path: forwardSlashes(path) });
}

export function checkConversationUploadRateLimit(remoteAddress: string): boolean {
  const now = Date.now();
  // Prune stale entries at most once per rate-limit window to avoid O(n)
  // scans on every request. The hard size cap is still enforced after pruning.
  if (now - lastRateLimitPruneAt > UPLOAD_RATE_LIMIT_WINDOW_MS) {
    lastRateLimitPruneAt = now;
    for (const [ip, entry] of uploadRateLimit) {
      if (now > entry.resetAt) {
        uploadRateLimit.delete(ip);
      }
    }
  }
  // If still over cap after pruning stale entries, evict oldest entries
  // (Map iteration order is insertion order).
  while (uploadRateLimit.size >= UPLOAD_RATE_LIMIT_MAP_MAX) {
    const firstKey = uploadRateLimit.keys().next().value;
    if (firstKey !== undefined) {
      uploadRateLimit.delete(firstKey);
    } else {
      break;
    }
  }
  const entry = uploadRateLimit.get(remoteAddress);
  if (!entry || now > entry.resetAt) {
    uploadRateLimit.set(remoteAddress, { count: 1, resetAt: now + UPLOAD_RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (entry.count >= UPLOAD_RATE_LIMIT_MAX) {
    return false;
  }
  entry.count++;
  return true;
}

function readUploadFile(filePath: string): Promise<Buffer> {
  return Promise.race([
    readFile(filePath),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Upload read timeout')), UPLOAD_READ_TIMEOUT_MS),
    ),
  ]);
}

export async function handleConversationImageUploadFile(
  name: string,
  filename: string,
  filePath: string,
  mimeType: string,
): Promise<ReturnType<typeof jsonResponse>> {
  const bytes = await readUploadFile(filePath);
  return handleConversationImageUpload(name, filename, bytes, mimeType);
}

/** PAN-6034: upload into Home's draft folder `draft-<draftId>`, before any conversation exists. */
export async function handleDraftImageUploadFile(
  draftId: string,
  filename: string,
  filePath: string,
  mimeType: string,
): Promise<ReturnType<typeof jsonResponse>> {
  if (!isValidDraftId(draftId)) return jsonResponse({ error: 'Invalid draftId' }, { status: 400 });
  const bytes = await readUploadFile(filePath);
  return storeAttachmentUpload(draftAttachmentDirName(draftId), filename, bytes, mimeType);
}

/** PAN-6034: the undo of a draft upload; removes only a file inside that draft's folder. */
export async function handleDraftImageDelete(
  draftId: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  if (!isValidDraftId(draftId)) return jsonResponse({ error: 'Invalid draftId' }, { status: 400 });
  const path = typeof body['path'] === 'string' ? body['path'].trim() : '';
  if (!path) return jsonResponse({ error: 'path is required' }, { status: 400 });
  const removed = await removeConversationAttachment(draftAttachmentDirName(draftId), path);
  if (!removed) return jsonResponse({ error: 'Attachment not found for draft' }, { status: 404 });
  return jsonResponse({ ok: true });
}

export async function handleConversationImageDelete(
  name: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) {
    return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  }
  const path = typeof body['path'] === 'string' ? body['path'].trim() : '';
  if (!path) {
    return jsonResponse({ error: 'path is required' }, { status: 400 });
  }
  const removed = await removeConversationAttachment(name, path);
  if (!removed) {
    return jsonResponse({ error: 'Attachment not found for conversation' }, { status: 404 });
  }
  return jsonResponse({ ok: true });
}

const DEFAULT_MESSAGE_DEPENDENCIES: ConversationMessageDependencies = {
  resolveSessionFile: async () => null,
  generateAiTitle: async () => {},
};

/**
 * PAN-5111: true when `toolUseId` is one of the conversation's pending
 * AskUserQuestions right now. Checked before delivery, so a stale caller id
 * never earns an answer note.
 */
async function isPendingConversationQuestion(
  name: string,
  toolUseId: string,
  deps: ConversationMessageDependencies,
): Promise<boolean> {
  try {
    const conv = getConversationByName(name);
    const file = conv ? await deps.resolveSessionFile(conv) : null;
    if (!file) return false;
    return (await getPendingQuestions(file)).some((q) => q.toolId === toolUseId);
  } catch {
    return false;
  }
}

/**
 * Delivers an operator message to a conversation. An optional
 * `answersToolUseId` names the pending AskUserQuestion the message answers;
 * when it was pending and delivery succeeded, the push history records the
 * question as answered (PAN-5111).
 */
export async function handleConversationMessage(
  name: string,
  body: Record<string, unknown>,
  deps: ConversationMessageDependencies = DEFAULT_MESSAGE_DEPENDENCIES,
): Promise<ReturnType<typeof jsonResponse>> {
  const answersToolUseId = typeof body['answersToolUseId'] === 'string' ? body['answersToolUseId'].trim() : '';
  if (!answersToolUseId) return deliverConversationMessage(name, body, deps);
  const verified = await isPendingConversationQuestion(name, answersToolUseId, deps);
  const response = await deliverConversationMessage(name, body, deps);
  // PAN-6286: another sender's message is not the operator's answer.
  const fromOperator = !deps.sender || isOperatorSender(deps.sender);
  if (verified && fromOperator && response.status < 300) {
    noteOperatorAnswer(`auq:${answersToolUseId}`);
    // PAN-7905: a chat ask of this question names the answer once it is closed.
    if (typeof body['message'] === 'string') noteGivenAnswer(name, answersToolUseId, { message: body['message'] });
  }
  return response;
}

/**
 * PAN-8169 D-10: a conversation that waits for its first start keeps the operator's text; everyone
 * else is asked to send again later. Null: it started meanwhile, so the message is delivered as usual.
 */
function keepForStart(
  conv: Conversation,
  message: string,
  origin: MessageOrigin,
  gate: ConversationDeliveryGate,
): ReturnType<typeof jsonResponse> | null {
  if (origin !== 'typed') {
    return jsonResponse({
      error: 'This conversation has not started yet. Send the message again after it starts.',
      code: 'awaiting-start',
      deliveryUnknown: false,
      retryable: true,
    }, { status: 409 });
  }
  if (!gate.commit()) return cancelledBeforeDeliveryResponse();
  const kept = keepMessageForStart(conv.name, message);
  switch (kept.status) {
    case 'kept':
      return jsonResponse({ ok: true, kept: true, message: kept.message }, { status: 202 });
    case 'invalid':
      return jsonResponse({ error: kept.error, code: kept.code }, { status: 422 });
    case 'queue-full':
      return jsonResponse({ error: 'Too many queued messages (max 20)', code: 'queue-full' }, { status: 409 });
    case 'not-waiting':
      return null;
  }
}

/** Names a conversation that has only its default title after `message`. */
function titleFromMessage(conv: Conversation, message: string, deps: ConversationMessageDependencies): void {
  if (conv.titleSource !== 'default') return;
  const derivedTitle = derivePromptTitle(message);
  if (derivedTitle) updateConversationTitle(conv.name, derivedTitle, 'auto');
  void deps.generateAiTitle(conv.name, message).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[TITLE-GEN-FAILED] AI title generation FAILED for "${conv.name}" — NO RETRY, NO FALLBACK:`, msg);
  });
}

async function deliverConversationMessage(
  name: string,
  body: Record<string, unknown>,
  deps: ConversationMessageDependencies,
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  const refusal = conversationWriteRefusal(conv); if (refusal) return refusal;
  const draining = shutdownDrainingRefusal(); if (draining) return draining; // PAN-5342
  if (isRewinding(conv.name)) return jsonResponse({ error: 'Rewinding conversation', code: 'rewinding', retryable: true }, { status: 409 }); // PAN-5852 D-17
  if (conv.status === 'ended') {
    return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });
  }

  const message = typeof body['message'] === 'string' ? body['message'].trim() : '';
  if (!message) return jsonResponse({ error: 'Message is required' }, { status: 400 });
  if (message.length > MAX_MESSAGE_LENGTH) {
    return jsonResponse({ error: `Message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters` }, { status: 400 });
  }

  // Routing order is deliberate: validate → /pan route → native compact →
  // attachments → harness delivery. Intercepting the portable namespace here
  // keeps operator commands out of prompt transforms, control channels, PTY/tmux
  // delivery, and harness transcripts while ordinary text follows the old path.
  // PAN-5237: every irreversible step first claims the cancel gate (commit());
  // after a commit, a cancel request answers `delivered`.
  const gate = deps.deliveryGate ?? OPEN_DELIVERY_GATE;
  if (isComposerCommandMessage(message) && !gate.commit()) return cancelledBeforeDeliveryResponse();
  try {
    const result = await handleComposerCommandMessage({
      message,
      confirmation: composerCommandConfirmationFromBody(body),
      authorize: deps.authorizeComposerCommand,
      target: {
        kind: 'conversation',
        id: conv.name,
        harness: conv.harness ?? 'claude-code',
        cwd: conv.cwd,
        issueId: conv.issueId ?? undefined,
      },
    });
    if (result !== null) {
      return jsonResponse(result, { status: composerCommandResultHttpStatus(result) });
    }
  } catch (error) {
    if (error instanceof ComposerCommandConfirmationError) {
      return jsonResponse({
        error: error.message,
        code: error.code,
      }, { status: 422 });
    }
    // PAN-6231: a refused composer command is not run and is not delivered as text.
    if (error instanceof ComposerCommandRefusedError) {
      return jsonResponse({ error: error.message, code: error.code }, { status: 403 });
    }
    if (!(error instanceof ComposerCommandParseError)) throw error;
    const status = error.code === 'unknown-command' ? 404 : error.code === 'unknown-flag' ? 422 : 400;
    return jsonResponse({
      error: error.message,
      code: error.code,
      token: error.token,
      expected: error.expected,
    }, { status });
  }

  // PAN-7204: a missing sender is Overdeck itself, never the operator.
  const origin: MessageOrigin = deps.origin ?? (deps.sender ? originOfSender(deps.sender) : 'system');
  if (conv.awaitingStart) {
    const kept = keepForStart(conv, message, origin, gate);
    if (kept) {
      if (kept.status < 300) titleFromMessage(conv, message, deps);
      return kept;
    }
  }

  const interceptManualCompact = deps.shouldInterceptManualCompact ?? shouldInterceptManualCompact;
  if (getHarnessBehavior(conv.harness).capabilities.nativeManualCompact && interceptManualCompact(message)) {
    const compactSessionFile = await deps.resolveSessionFile(conv);
    if (!compactSessionFile || !existsSync(compactSessionFile)) {
      return jsonResponse({ error: `No session file found for conversation ${conv.name}` }, { status: 400 });
    }
    if (!gate.commit()) return cancelledBeforeDeliveryResponse();
    const compactResult = await compactConversationNative(compactSessionFile, conv.name);
    setConversationClaudeSessionId(conv.name, compactResult.forkedSessionId);
    // PAN-2652: the view now follows the compacted fork, so the live process must
    // move to it too: restart the runtime with --resume <fork>. Loaded lazily so
    // this module does not pull the runtime launch graph into every importer.
    const { handleConversationResume, stopConversationRuntime } = await import('./conversation-runtime.js');
    await stopConversationRuntime(conv, conv.name);
    const resumed = await handleConversationResume(conv.name, { sendResumeContract: false }, {
      resolveSessionFile: deps.resolveSessionFile, resumeCause: 'system',
    });
    if (resumed.status !== 200) {
      // The fork is recorded and the old runtime is stopped; say so instead of reporting success.
      return jsonResponse({
        ok: false, compacted: true, restarted: false, mode: 'overdeck-native', model: compactResult.model,
        error: `Compaction completed but the runtime restart failed (status ${resumed.status}); resume the conversation to continue on the compacted session`,
      }, { status: 502 });
    }
    return jsonResponse({ ok: true, compacted: true, mode: 'overdeck-native', model: compactResult.model, restarted: true });
  }

  const allAttachmentPaths = extractConversationAttachmentPaths(message);
  if (allAttachmentPaths.length > MAX_ATTACHMENT_PATHS_PER_MESSAGE) {
    return jsonResponse(
      { error: `Message contains too many attachment references (maximum ${MAX_ATTACHMENT_PATHS_PER_MESSAGE})` },
      { status: 400 },
    );
  }

  const managedChecks: Array<
    | { managed: false; attachmentPath: string }
    | { managed: true; attachmentPath: string; hasAttachment: boolean }
  > = [];
  for (let i = 0; i < allAttachmentPaths.length; i += ATTACHMENT_CHECK_BATCH_SIZE) {
    const batch = allAttachmentPaths.slice(i, i + ATTACHMENT_CHECK_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (attachmentPath) => {
        const managed = await isManagedConversationAttachmentPath(attachmentPath);
        if (!managed) return { managed: false as const, attachmentPath };
        const hasAttachment = await hasConversationAttachment(conv.name, attachmentPath);
        return { managed: true as const, attachmentPath, hasAttachment };
      }),
    );
    managedChecks.push(...batchResults);
  }
  for (const check of managedChecks) {
    if (check.managed && !check.hasAttachment) {
      return jsonResponse({ error: 'One or more attached images are unavailable for this conversation' }, { status: 400 });
    }
  }
  const managedAttachmentPaths = managedChecks
    .filter((c): c is { managed: true; attachmentPath: string; hasAttachment: boolean } => c.managed)
    .map((c) => c.attachmentPath);

  const harness: RuntimeName = conv.harness ?? 'claude-code';
  const behavior = getHarnessBehavior(harness);
  // PAN-4292: Pi routes deliverAs over its control channel (pickDeliverAs).
  // Every other harness steers only with send-now keys, and has no
  // follow-up mode; refuse rather than deliver a plain submit (D13).
  const requestedDeliverAs = body['deliverAs'];
  const steer = requestedDeliverAs === 'steer' && !isPiControlChannelHarness(harness);
  if (!isPiControlChannelHarness(harness) && (requestedDeliverAs === 'steer' || requestedDeliverAs === 'follow_up')) {
    if (requestedDeliverAs === 'follow_up' || behavior.steerKind !== 'send-now-keys') {
      return jsonResponse({
        error: `${behavior.displayName} has no ${requestedDeliverAs === 'steer' ? 'steer' : 'follow-up'} delivery`,
        code: 'steer-unsupported',
        deliveryUnknown: false,
        retryable: false,
      }, { status: 422 });
    }
  }
  const supportsImages = modelSupportsImages(conv.model ?? '');
  const partition = partitionAttachmentsForModel(message, managedAttachmentPaths, supportsImages);
  const outboundMessage = partition.outboundMessage;
  const effectiveAttachmentPaths = partition.effectiveAttachmentPaths;
  const droppedImageCount = partition.droppedImageCount;

  if (droppedImageCount > 0 && !outboundMessage && effectiveAttachmentPaths.length === 0) {
    return jsonResponse(
      { error: `${conv.model ?? 'This model'} can't read images. Switch to a vision-capable model to send images.` },
      { status: 422 },
    );
  }

  // PAN-5852: the "before this message" snapshot for Edit from here → Revert files too.
  // PAN-6022: it is also the turn's begin snapshot; where rewind skips (primary checkouts) take a tb- one.
  const rewindId = await captureRewindSnapshot(conv);
  if (rewindId) {
    noteTurnBegin(conv.tmuxSession, parseRewindSnapshotId(rewindId)!.capturedAtMs);
    void pruneRewindSnapshots(conv.cwd, conv.tmuxSession).catch((error: unknown) => console.warn(`[conversations] rewind snapshot prune failed for ${conv.name}:`, error));
  } else if (!(await isRewindSnapshotTarget(conv.cwd))) {
    await captureTurnSnapshot(conv, 'begin');
  }
  const transformForHarness = deps.transformMessageForHarness ?? transformMessageForHarness;
  const skillMessage = await (deps.rewriteTypedSkill ?? rewriteTypedSkill)(outboundMessage, harness, { conversationName: conv.name });
  let deliveredMessage = transformForHarness(skillMessage, harness, effectiveAttachmentPaths);
  if (behavior.injectsPromptTimeMemory) {
    deliveredMessage = await injectPiConversationMemory(
      { cwd: conv.cwd, issueId: conv.issueId, conversationName: conv.name, harness },
      deliveredMessage,
    );
  }

  let switchedFromSubagent: string | undefined;
  let steerDegraded: string | undefined;
  if (isPiControlChannelHarness(harness)) {
    if (!gate.commit()) return cancelledBeforeDeliveryResponse();
    await withMessageOrigin(conv.tmuxSession, deliveredMessage, { origin, senderId: deps.sender?.id ?? null }, () =>
      deliverConversationViaControlChannel(conv, deliveredMessage, {
        source: deps.sender && !isOperatorSender(deps.sender) ? 'orchestrator' : 'operator',
        deliverAs: pickDeliverAs(body['deliverAs']),
      }));
  } else {
    // PAN-6360 trigger 1: a conversation refused for the old Claude account moves
    // now, before any pane work, then gets this message. A failed move keeps
    // the message in the composer for Resend.
    // Only a harness whose traffic can spend the Claude sign-in (Claude Code: `by-model`) can be stranded.
    if (behavior.capabilities.planAccountRoute === 'by-model') {
      const accountMove = await (deps.ensureOnCurrentClaudeAccount ?? ensureOnCurrentClaudeAccount)(conv.tmuxSession, 'composer');
      if (accountMove.outcome === 'failed') {
        return jsonResponse({
          error: `Not delivered: moving this session to the current Claude account failed: ${accountMove.error}`,
          code: 'not-delivered',
          deliveryUnknown: false,
          retryable: true,
        }, { status: 502 });
      }
    }
    // PAN-5237: a cancelled send does no pane work at all (no ensure-main keys).
    if (gate.isCancelled()) return cancelledBeforeDeliveryResponse();
    if (behavior.capabilities.paneInputGuard) {
      // PAN-4278: never paste into a permission prompt. Checked BEFORE
      // ensure-main, whose Down/Enter would move the menu cursor and answer it.
      // Only a prompt on the pane holds the message — a stale hook entry alone
      // must never block sends.
      const pendingPermission = await (deps.conversationPendingPermission ?? conversationPendingPermission)(conv);
      if (pendingPermission?.answerable) {
        console.log(`[conversations] ${conv.name}: holding message — permission prompt pending (${pendingPermission.agentLabel})`);
        return jsonResponse({
          error: 'Waiting: the agent needs a permission answer first',
          code: 'permission-pending',
          deliveryUnknown: false,
          retryable: true,
        }, { status: 409 });
      }
      const ensure = deps.ensureMainInputTarget ?? ensureMainInputTarget;
      const target = await ensure(conv.tmuxSession);
      if (!target.ok) {
        return jsonResponse({
          error: target.reason,
          code: 'input-target-not-main',
          inputTarget: target.inputTarget,
          deliveryUnknown: false,
          retryable: true,
        }, { status: 409 });
      }
      switchedFromSubagent = target.switchedFromSubagent;
    }

    let watchFromByteOffset: number | null = null;
    if (behavior.capabilities.transcriptDeliveryReceipt && conv.claudeSessionId) {
      const snapshot = await captureTranscriptUserRecordSnapshot(conv.cwd, conv.claudeSessionId);
      watchFromByteOffset = snapshot.readOffset ?? snapshot.fileSize ?? 0;
    }

    const deliver = deps.deliverAgentMessage ?? deliverAgentMessage;
    let delivery: DeliveryResult;
    try {
      const method = resolveConversationDeliveryMethod(conv);
      // PAN-4185: a bare Kimi conversation gets the operator's text without the context envelope.
      let kimiSessionId: string | null = null;
      if (behavior.capabilities.contextChannel === 'initial-message-envelope' && !conv.bareContext) {
        // The composer enables the moment the tmux session exists, but the
        // spawn path may still be diffing Kimi's session bucket to capture the
        // session id (up to 60s). Wait for the pointer file — bounded under the
        // frontend's 20s request timeout — instead of failing the first
        // message with "captured kimi-session-id is missing".
        kimiSessionId = await waitForManagedKimiSessionId(conv.tmuxSession);
        if (!kimiSessionId) {
          return jsonResponse(
            { error: 'Kimi session is still starting (no captured kimi-session-id yet). Wait a moment and send again.' },
            { status: 503 },
          );
        }
      }
      // PAN-5237: the commit point for pane delivery, right before the paste.
      if (!gate.commit()) return cancelledBeforeDeliveryResponse();
      const options: DeliverAgentMessageOptions = {
        ...(deps.sender ? { sender: deps.sender } : { origin }),
        ...(kimiSessionId ? { kimiContext: { workspace: conv.cwd, sessionId: kimiSessionId } } : steer ? { submit: 'steer' as const } : {}),
      };
      delivery = await deliver(conv.tmuxSession, deliveredMessage, 'conversation-message', method, options);
    } catch (deliveryErr: unknown) {
      const errMsg = deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr);
      if (errMsg.includes('MessageDeliveryFailed')) {
        return jsonResponse({ error: errMsg.replace('MessageDeliveryFailed: ', '') }, { status: 503 });
      }
      throw deliveryErr;
    }
    // PAN-4278: a returned failure (a Herdr refusal or throw, a guard refusal)
    // used to be dropped here, so the composer showed "Sent" for a message
    // nothing typed. Report it; the operator resends.
    const senderRefusal = senderRefusalOf(delivery.failure);
    if (senderRefusal) {
      gate.notDelivered?.();
      return jsonResponse({ error: senderRefusal, code: 'sender-refused', deliveryUnknown: false, retryable: false }, { status: 403 });
    }
    if (!delivery.ok) {
      gate.notDelivered?.();
      console.warn(`[conversations] ${conv.name}: not delivered via ${delivery.path}: ${delivery.failure ?? 'unknown failure'}`);
      return jsonResponse({
        error: `Not delivered: ${delivery.failure ?? 'the terminal refused the message'}`,
        code: 'not-delivered',
        deliveryUnknown: false,
        ...(refusedBeforeTyping(delivery.failure) ? {} : { mayHaveTyped: true }), // PAN-7651: an automatic sender must not repeat it
        retryable: true,
      }, { status: 502 });
    }
    console.log(`[conversations] ${conv.name}: delivered via ${delivery.path}${delivery.deduplicated ? ' (deduplicated)' : ''}${steer ? (delivery.steered === false ? ` (steer degraded: ${delivery.failure})` : ' (steered)') : ''}`);
    if (steer && delivery.steered === false) steerDegraded = delivery.failure ?? 'delivered as a normal submit';

    if (watchFromByteOffset !== null && conv.claudeSessionId) {
      void watchForEatenConversationMessage({
        conversationName: conv.name,
        tmuxSession: conv.tmuxSession,
        cwd: conv.cwd,
        sessionId: conv.claudeSessionId,
        message: deliveredMessage,
        deliveryMethod: resolveConversationDeliveryMethod(conv),
        ...(steer ? { submit: 'steer' as const } : {}),
        ...(deps.sender ? { sender: deps.sender } : { origin }),
        fromByteOffset: watchFromByteOffset,
      }).then((outcome) => {
        if (outcome === 'redelivered') {
          console.log(`[conversations] ${conv.name}: redelivered message eaten by submit-time compaction (PAN-1635)`);
        }
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[conversations] eaten-message watcher failed for ${conv.name}: ${msg}`);
      });
    }
  }

  titleFromMessage(conv, message, deps);

  return jsonResponse({
    ok: true,
    ...(droppedImageCount > 0 ? { imagesDropped: droppedImageCount } : {}),
    ...(behavior.capabilities.paneInputGuard ? { inputTarget: 'main' } : {}),
    ...(switchedFromSubagent ? { switchedFromSubagent } : {}),
    ...(steerDegraded ? { steerDegraded } : {}),
  });
}
