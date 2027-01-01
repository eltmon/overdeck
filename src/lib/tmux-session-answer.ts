/**
 * What a failed tmux look says (PAN-3923): the session is `missing`, or tmux
 * gave no answer (`error`). It imports nothing, so `tmux.ts` can use it as well
 * as `agents/tmux-session-query.ts`, which imports `tmux.ts` (PAN-8358).
 */

export type TmuxSessionAnswer = 'exists' | 'missing' | 'error';

export interface HasSessionQueryOptions {
  /** How to read a missing tmux binary. Defaults to `missing` (the Herdr legacy check). */
  readonly noBinary?: 'missing' | 'error';
}

/**
 * Classify an async `has-session` failure. `execFile`'s promise rejects with
 * the exit code in `code` (only the sync call sets `status`), and with
 * `killed` when its timeout fired. A tmux server that is not running, or whose
 * socket is gone, holds no session: that is `missing`, not `error` — on a
 * Herdr host with no tmux server, every probe lands there.
 *
 * A missing tmux binary (`ENOENT`) depends on who asks (PAN-3923 review 2).
 * The legacy check on a Herdr host reads it as `missing`: that host needs no
 * tmux and holds no tmux session. A tmux-backend host requires the binary, so
 * there it means this process cannot see tmux (e.g. a PATH without it), not
 * that the fleet is dead: pass `noBinary: 'error'`.
 */
export function classifyHasSessionFailure(
  cause: unknown,
  options: HasSessionQueryOptions = {},
): Exclude<TmuxSessionAnswer, 'exists'> {
  const error = cause as { stderr?: string | Buffer; code?: string | number; killed?: boolean };
  if (error?.killed) return 'error';
  if (error?.code === 'ENOENT') return options.noBinary ?? 'missing';
  const stderr = String(error?.stderr ?? '');
  // tmux 3.4 answers `has-session` on a running server with zero sessions with
  // "no current target", not "can't find session" — still no such session.
  const noSuchSession = /can't find session:|no current target|no server running on|error connecting to .*\(No such file or directory\)/i;
  return error?.code === 1 && noSuchSession.test(stderr) ? 'missing' : 'error';
}
