/**
 * The Codex host's `continue-after-sign-in` op (PAN-7429).
 *
 * Messages that failed on an expired sign-in are already in the thread, so one
 * turn with empty input answers them and no message text is sent again. The
 * timer, the button and a second tab can all ask at once, and only the host sees
 * them all: it reads the rollout itself, and between that read and the request
 * there is no `await`, so it accepts one call for each failed turn.
 */
import { readCodexSignInRun, SIGN_IN_RESUME_TRIGGER } from '../conversations/codex-sign-in-run.js';
import type { CodexAppServerState, TurnOptions } from './app-server-manager.js';

type JsonRecord = Record<string, unknown>;

export type SignInHostRefusal = 'no-thread' | 'turn-active' | 'turn-changed' | 'work-may-have-begun' | 'already-continued';

export interface SignInHostContext {
  manager: {
    getState(): Readonly<CodexAppServerState>;
    continueThread?(trigger: string, options?: TurnOptions): Promise<unknown>;
  };
  /** Failed turns this host continued; the op adds to it. */
  continued: Set<string>;
  effort: string;
  /** Whether a saved thread and a model are known. Without them, opening would start a new thread. */
  canOpenThread: boolean;
  /** Opens the saved thread strictly. */
  openThread(): Promise<void>;
  rolloutPath(): string | undefined;
  recordContinue(data: { failedTurnId: string; turnId: string | undefined }): Promise<void>;
}

function refuse(code: SignInHostRefusal, error: string): { status: number; body: JsonRecord } {
  return { status: 409, body: { code, error } };
}

function startedTurnId(result: unknown): string | undefined {
  const id = (result as { turn?: { id?: unknown } } | null | undefined)?.turn?.id;
  return typeof id === 'string' ? id : undefined;
}

export async function handleSignInHostOp(op: JsonRecord, context: SignInHostContext): Promise<{ status: number; body: JsonRecord }> {
  const { manager, continued } = context;
  const { failedTurnId } = op;
  if (typeof failedTurnId !== 'string' || !failedTurnId) return { status: 400, body: { error: 'failedTurnId is required' } };
  if (!manager.continueThread) return { status: 400, body: { error: 'This Codex host cannot continue a thread' } };

  if (!manager.getState().threadId) {
    if (!context.canOpenThread) return refuse('no-thread', 'the conversation has no Codex thread to continue');
    try {
      await context.openThread();
    } catch (error) {
      return refuse('no-thread', error instanceof Error ? error.message : String(error));
    }
  }
  const rolloutPath = context.rolloutPath();
  if (!manager.getState().threadId || !rolloutPath) return refuse('no-thread', 'the Codex thread has no rollout');

  const run = await readCodexSignInRun(rolloutPath);

  // No `await` from here to continueThread: racing calls must see the claim.
  if (continued.has(failedTurnId)) return refuse('already-continued', 'the failed turn was already continued');
  if (manager.getState().activeTurnId) return refuse('turn-active', 'a Codex turn is running');
  if (run?.failedTurnId !== failedTurnId) return refuse('turn-changed', 'the failed turn is not the newest turn');
  if (run.workMayHaveBegun && op.confirmed !== true) return refuse('work-may-have-begun', 'the failed turn may have done some work');
  continued.add(failedTurnId);
  let result: unknown;
  try {
    result = await manager.continueThread(SIGN_IN_RESUME_TRIGGER, { effort: context.effort });
  } catch (error) {
    continued.delete(failedTurnId);
    throw error;
  }
  await context.recordContinue({ failedTurnId, turnId: startedTurnId(result) });
  return { status: 200, body: { ok: true } };
}
