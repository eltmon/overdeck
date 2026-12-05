/**
 * `POST /api/self/cli` (PAN-5754 D-7, FR-7): run a forwarded `pan` verb for the calling agent.
 *
 * An isolated agent's CLI cannot reach the operator credential or the terminal sockets, so verbs
 * that need them are sent here as `{ argv, stdin? }` (argv at most 64 elements of 8 KiB; stdin at
 * most 1 MiB). The caller comes from the agent token only (`self-caller.ts`). No matching row:
 * 404 `verb-not-forwarded` (the CLI then runs the verb locally). A role the row does not list: 403
 * `role-not-allowed`. Any validation failure: 400 with its code (`services/self-cli-argv.ts`).
 * Otherwise the verb runs as a self job and the route answers like the other self routes: done
 * within WAIT_CHUNK_MS, or `running` with the `next` wait to make.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { WAIT_CHUNK_MS } from '../../../lib/mcp/tool.js';
import { jsonResponse } from '../http-helpers.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import { buildSelfCliArgv, SelfCliError, type SelfCliArgvDeps } from '../services/self-cli-argv.js';
import { matchSelfCliVerb, SELF_CLI_VERBS, type SelfCliVerb } from '../services/self-cli-verbs/index.js';
import { selfJobAnswer, selfJobs, type SelfJobs } from '../services/self-jobs.js';
import { type DashboardCredential, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import type { SelfRouteResult } from './self-jobs.js';

export const SELF_CLI_MAX_ARGS = 64;
export const SELF_CLI_MAX_ARG_BYTES = 8 * 1024;
export const SELF_CLI_MAX_STDIN_BYTES = 1024 * 1024;

export interface SelfCliRouteDeps extends SelfCliArgvDeps {
  jobs?: SelfJobs;
  caller?: SelfCallerDeps;
  verbs?: readonly SelfCliVerb[];
}

const badRequest = (error: string, code = 'bad-request'): SelfRouteResult => ({ status: 400, body: { error, code } });

export async function handleSelfCli(
  credential: DashboardCredential | null,
  body: unknown,
  signal?: AbortSignal,
  deps: SelfCliRouteDeps = {},
): Promise<SelfRouteResult> {
  const resolved = selfCallerFromCredential(credential, deps.caller);
  if (!resolved.ok) return { status: resolved.status, body: resolved.body };
  const caller = resolved.caller;
  const { argv, stdin } = (body ?? {}) as { argv?: unknown; stdin?: unknown };
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > SELF_CLI_MAX_ARGS
    || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0') || Buffer.byteLength(arg) > SELF_CLI_MAX_ARG_BYTES)) {
    return badRequest(`argv must be 1 to ${SELF_CLI_MAX_ARGS} strings of at most ${SELF_CLI_MAX_ARG_BYTES} bytes`);
  }
  if (stdin !== undefined && (typeof stdin !== 'string' || Buffer.byteLength(stdin) > SELF_CLI_MAX_STDIN_BYTES)) {
    return badRequest('stdin must be a string of at most 1 MiB');
  }
  const words = argv as string[];
  const row = matchSelfCliVerb(words, deps.verbs ?? SELF_CLI_VERBS);
  if (row === null) return { status: 404, body: { error: `pan ${words.slice(0, 2).join(' ')} is not forwarded`, code: 'verb-not-forwarded' } };
  if (caller.role === null || !(row.roles as readonly string[]).includes(caller.role)) {
    return { status: 403, body: { error: `a ${caller.role ?? 'role-less'} agent may not run pan ${row.prefix.join(' ')}`, code: 'role-not-allowed' } };
  }
  if (stdin !== undefined && !row.stdin) return badRequest(`pan ${row.prefix.join(' ')} takes no stdin`, 'stdin-not-accepted');
  if (row.stdin && stdin === undefined) return badRequest(`pan ${row.prefix.join(' ')} reads its input from stdin`, 'stdin-required');

  let jobArgv: string[];
  try {
    jobArgv = await buildSelfCliArgv(row, words, caller, deps);
  } catch (error) {
    if (error instanceof SelfCliError) return { status: error.status, body: { error: error.message, code: error.code } };
    throw error;
  }
  const jobs = deps.jobs ?? selfJobs;
  const started = jobs.startCli(caller, jobArgv, { ...(typeof stdin === 'string' ? { stdin } : {}), longRunning: row.longRunning === true });
  if (!started.ok) return { status: 429, body: { error: started.error, code: started.code } };
  const state = await jobs.wait(started.jobId, caller, WAIT_CHUNK_MS, signal);
  return state === null ? { status: 404, body: { error: 'no such job', code: 'unknown-job' } } : { status: 200, body: selfJobAnswer(state) };
}

export function makeSelfCliRouteLayer(deps: SelfCliRouteDeps = {}) {
  return HttpRouter.add(
    'POST',
    '/api/self/cli',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const credential = resolveRequestCredential(request);
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
      const result = yield* Effect.promise((signal) => handleSelfCli(credential, body, signal, deps));
      return jsonResponse(result.body, { status: result.status });
    })),
  );
}

export const selfCliRouteLayer = makeSelfCliRouteLayer();
