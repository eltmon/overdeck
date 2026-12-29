/**
 * The object one Linear delegation command's handling shares (PAN-6149 D-19).
 *
 * `LinearCommandRun` logs one `[linear-agent] <deliveryId> <outcome>` line per outcome, posts
 * activities to the command's Agent Session and records the session's state. It and the texts both
 * the delegation handler (`factory-linearStart.ts`) and the reply module (`factory-linearReply.ts`)
 * use live here, in a leaf module, so the handler can import the reply module without an import
 * cycle. This module imports only the Linear API client, the directory request errors, the session
 * map's types and contract types. `factory-linearStart.ts` re-exports every name it moved here, so
 * existing imports keep working.
 */
import type { DelegationEffect } from '@overdeck/contracts';

import type { ApprovedMessage, Passed } from './approval-gate.js';
import { approvedWriter } from './approved-writer.js';
import type { IntegrationHandlerOutcome } from './integration-handlers.js';
import { IntegrationRequestError } from './integration-requests.js';
import { LinearApiError, type LinearActivity, type LinearAgentApi } from './linear-agent-api.js';
import type { LinearPendingTurn, LinearSessionRecord, LinearSessionState, LinearSessionStore } from './linear-sessions.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';

/** Seconds the directory waits before re-sending a command that met a transient Linear failure (D-4). */
export const LINEAR_RETRY_AFTER_SECONDS = 60;

export const NO_ISSUE_ERROR = 'Overdeck can only run a session that belongs to an issue.';
export const UNPARSEABLE_ERROR =
  'Overdeck cannot run this issue because its team key is not made only of letters. Overdeck issue ids look like ENG-42.';
export const trackerMismatchError = (teamKey: string, projectName: string, tracker: string, id: string): string =>
  `Team ${teamKey} belongs to the Overdeck project ${projectName}, which tracks its issues in ${tracker}, so Overdeck did not start ${id}.`;

export type RunCommand = Extract<DelegationEffect, { kind: 'run' }>['command'];
export type PostResult = 'posted' | 'transient' | 'permanent';

/** D-4: a Linear or directory failure that a later redelivery may not meet. */
export function isTransient(error: unknown): boolean {
  if (error instanceof LinearApiError) return error.code === 'unavailable';
  if (error instanceof IntegrationRequestError) return error.code === 'offline' || error.code === 'timeout' || error.code === 'upstream_unavailable';
  return false;
}

/**
 * PAN-7396: Linear, or overdeck.ai which hands out its token, was not reached.
 * That is no attempt: a sender keeps what it has to say and does not count it.
 */
export function gaveNoAnswer(error: unknown): boolean {
  return isNoAnswer(error) || (error instanceof IntegrationRequestError && error.code === 'offline');
}

/** A project an issue identifier resolves to (its prefix is claimed in projects.yaml). */
export interface ResolvedLinearProject {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectPath: string;
}

/** What a `LinearCommandRun` itself needs; the handler's and the reply module's deps extend it. */
export interface LinearRunDeps {
  readonly sessions: Pick<LinearSessionStore, 'get' | 'upsert'>;
  now(): number;
  log?(line: string): void;
}

/** Everything one command's handling shares. */
export class LinearCommandRun<D extends LinearRunDeps = LinearRunDeps> {
  /** Whether something works on the command now. */
  handedOn = false;
  /** Why an approved command was not handed on; see `postBestEffort`. */
  held: string | null = null;

  constructor(
    readonly command: RunCommand,
    readonly sessionId: string,
    readonly api: LinearAgentApi,
    readonly deps: D,
    readonly passed: Passed,
    /** What the owner approved; absent for a message of the owner (PAN-7881). */
    readonly approved?: ApprovedMessage,
  ) {}

  /** Called before anything a model would read. The gate let a `no-model` command through because there was no such thing. */
  needsModel(): void {
    if (this.passed.by === 'no-model') throw new Error('this message has to wait for the owner');
  }

  /** `A person`, or the writer of an approved message. */
  get writer(): string {
    return this.approved === undefined ? 'A person' : `${approvedWriter('Linear', this.approved.writer)},`;
  }

  /**
   * The entries that the answer of a turn may answer, so it can wait for the owner too. A message that comes while
   * another one still waits for its answer may get one answer for both, so the ids of the open turn stay.
   */
  entriesOf(open: LinearPendingTurn | undefined): { readonly entryIds?: readonly string[] } {
    const entryIds = [...(open?.entryIds ?? []), ...(this.passed.entryId === undefined ? [] : [this.passed.entryId])];
    return entryIds.length === 0 ? {} : { entryIds };
  }

  log(outcome: string): void {
    const line = `[linear-agent] ${this.command.event.deliveryId} ${outcome}`;
    if (this.deps.log) this.deps.log(line);
    else console.info(line);
  }

  done(outcome: string): IntegrationHandlerOutcome {
    this.log(outcome);
    return { kind: 'done' };
  }

  failed(reason: string): IntegrationHandlerOutcome {
    this.log(reason);
    return { kind: 'failed', reason };
  }

  retry(): IntegrationHandlerOutcome {
    this.log('retry');
    return { kind: 'retry', retryAfterSeconds: LINEAR_RETRY_AFTER_SECONDS };
  }

  async post(activity: LinearActivity): Promise<PostResult> {
    try {
      await this.api.postActivity(this.command.installationId, this.sessionId, activity);
      return 'posted';
    } catch (error) {
      return isTransient(error) ? 'transient' : 'permanent';
    }
  }

  /**
   * A post whose failure changes nothing: logged by kind, then ignored. Until an approved command is handed
   * on, an error or a final answer is held back: it says why nothing started, and the gate decides who reads it.
   */
  async postBestEffort(activity: LinearActivity): Promise<void> {
    if (this.approved !== undefined && !this.handedOn && (activity.type === 'error' || activity.type === 'response')) {
      this.held = activity.body;
      return;
    }
    const result = await this.post(activity);
    if (result !== 'posted') this.log(`post_${result}`);
  }

  async record(fields: { readonly issueId: string; readonly teamKey: string; readonly projectKey: string | null; readonly state: LinearSessionState }): Promise<void> {
    const now = this.deps.now();
    const existing = await this.deps.sessions.get(this.sessionId);
    const record: LinearSessionRecord = {
      sessionId: this.sessionId,
      installationId: this.command.installationId,
      issueId: fields.issueId,
      teamKey: fields.teamKey,
      projectKey: fields.projectKey,
      runId: existing?.runId ?? null,
      state: fields.state,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      startedAt: existing?.startedAt ?? null,
    };
    await this.deps.sessions.upsert(record);
  }
}
