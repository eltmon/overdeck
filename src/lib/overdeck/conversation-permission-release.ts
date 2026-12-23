/**
 * PAN-7057: what a hook says about a call that waited for approval.
 *
 * An answer typed into the terminal passes through no Overdeck path, so it is
 * recorded here, when a hook shows what became of the call. And whichever path
 * let a long-waiting call run, the agent is told how long it waited: the
 * finished call's hook returns the note, so it lands beside the tool result and
 * nothing is typed into the session.
 */
import { formatPermissionWait, LATE_PERMISSION_ANSWER_MS } from '@overdeck/contracts';

import { recordPermissionAnswer, TERMINAL_ANSWER_PATH, type EmitPermissionAnswer } from '../permission-answer-record.js';
import {
  clearPermissionRequest,
  forgetOverdeckAllow,
  listPermissionRequests,
  peekOverdeckAllow,
  peekReleasedPermission,
  permissionSeenOnPane,
  takeReleasedPermission,
  type ConversationPermissionEntry,
} from './conversation-permission-registry.js';
import type { LegacyConversation as Conversation } from './conversations.js';

export type PermissionHookOutcome =
  /** `startedAt` is when the call began to run: the finish less its own run time. */
  | { kind: 'call-finished'; toolName: string; inputPreview: string; startedAt: string }
  | { kind: 'new-request' }
  | { kind: 'turn-ended'; at: string }
  | { kind: 'denied-by-rules' };

function lateCallNote(toolName: string, since: string, waitedMs: number): string {
  return `Overdeck: this ${toolName} call waited ${formatPermissionWait(waitedMs)} for permission (asked ${since}) and ran only just now. `
    + 'Files, branches and other sessions\' work may have changed since you asked. Check the current state before you rely on anything you read earlier.';
}

function isCall(entry: ConversationPermissionEntry | undefined, outcome: { toolName: string; inputPreview: string }): entry is ConversationPermissionEntry {
  return entry !== undefined && entry.toolName === outcome.toolName
    && (outcome.inputPreview === '' || entry.toolInputPreview === outcome.inputPreview);
}

/** Records a terminal answer the hook reveals; returns the note for the agent when the call waited too long. */
export function settlePermissionOnHook(
  conv: Pick<Conversation, 'name' | 'issueId'>,
  agentKey: string,
  outcome: PermissionHookOutcome,
  record?: EmitPermissionAnswer,
): string | null {
  const recordTerminal = (entry: ConversationPermissionEntry, answeredAt: string, answer: 'allowed' | 'outcome unknown') => {
    recordPermissionAnswer({
      subject: conv.name, kind: 'conversation', issueId: conv.issueId, toolName: entry.toolName || null,
      since: entry.requestedAt, answeredAt, answer, via: TERMINAL_ANSWER_PATH,
    }, record);
  };

  if (outcome.kind !== 'call-finished') {
    const released = takeReleasedPermission(conv.name, agentKey);
    // A turn cannot end with its prompt still up, even one no pane read saw go.
    const waiting = outcome.kind === 'turn-ended' ? listPermissionRequests(conv.name).find((entry) => entry.agentKey === agentKey) : undefined;
    // Overdeck's own answer was recorded when it was given.
    if (!peekOverdeckAllow(conv.name, agentKey)) {
      if (released) recordTerminal(released.entry, released.releasedAt, 'outcome unknown');
      if (waiting && outcome.kind === 'turn-ended') recordTerminal(waiting, outcome.at, 'outcome unknown');
    }
    forgetOverdeckAllow(conv.name, agentKey);
    return null;
  }

  const waiting = listPermissionRequests(conv.name).find((entry) => entry.agentKey === agentKey);
  const released = peekReleasedPermission(conv.name, agentKey)?.entry;
  const allow = peekOverdeckAllow(conv.name, agentKey);
  const entry = isCall(waiting, outcome) ? waiting : isCall(released, outcome) ? released : undefined;
  // An entry the pane has shown leaves with its prompt, so another call's finish says nothing about it.
  // One the pane never showed has only hooks to clear it, so any finished call of the thread does.
  if (waiting && (entry === waiting || !permissionSeenOnPane(conv.name, agentKey))) clearPermissionRequest(conv.name, agentKey);
  if (entry === released && entry) takeReleasedPermission(conv.name, agentKey);

  if (allow && allow.toolName === outcome.toolName && (!allow.inputPreview || !outcome.inputPreview || allow.inputPreview === outcome.inputPreview)) {
    forgetOverdeckAllow(conv.name, agentKey);
    const waitedMs = Date.parse(allow.answeredAt) - Date.parse(allow.since);
    return waitedMs > LATE_PERMISSION_ANSWER_MS ? lateCallNote(outcome.toolName, allow.since, waitedMs) : null;
  }
  if (!entry) return null;
  recordTerminal(entry, outcome.startedAt, 'allowed');
  const waitedMs = Date.parse(outcome.startedAt) - Date.parse(entry.requestedAt);
  return waitedMs > LATE_PERMISSION_ANSWER_MS ? lateCallNote(outcome.toolName, entry.requestedAt, waitedMs) : null;
}
