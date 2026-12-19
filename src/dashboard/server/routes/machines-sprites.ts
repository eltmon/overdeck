/**
 * Sprite machine route (PAN-5838 WI-8, FR-1).
 *
 * `POST /api/machines/sprites` `{ projectKey?, message?, harness?, model?, effort? }`
 * starts a Fly Sprite that runs `pan serve`, links it one way from here, and
 * optionally puts a project and a Claude Code conversation on it
 * (`addSpriteMachine`). It answers 201 `{ link, record, conversation? }`. The
 * whole flow runs in this one request, as `POST /api/machines/fly` does.
 *
 * Like every operator machines route it refuses requests that arrive through a
 * secure channel, so no linked machine can start Sprites on this machine's
 * account. It is not in `route-scopes.ts`, so it needs `admin`.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { FLY_MACHINE_ERROR_STATUS, FlyMachineError } from '../../../lib/anywhere/fly/provision.js';
import { SPRITE_MACHINE_ERROR_STATUS, SpriteMachineError } from '../../../lib/anywhere/sprites/provision.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { MachineLinkError } from '../services/machine-link-service.js';
import { addSpriteMachine, type AddSpriteMachineInput } from '../services/sprite-machine-service.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { ERROR_STATUS, notifyLinksChanged } from './machines.js';

/** The same ceiling as `POST /api/conversations`. */
const MAX_MESSAGE_LENGTH = 50_000;
const STRING_FIELDS = ['projectKey', 'message', 'harness', 'model', 'effort'] as const;

export function parseSpriteAddBody(text: string): AddSpriteMachineInput | string {
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    return 'body is not JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'body must be an object';
  const body = value as Record<string, unknown>;
  const input: AddSpriteMachineInput = {};
  for (const field of STRING_FIELDS) {
    const raw = body[field];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') return `${field} must be a string`;
    if (raw.trim() === '') return `${field} must not be empty`;
    input[field] = field === 'message' ? raw : raw.trim();
  }
  if (input.message !== undefined && input.message.length > MAX_MESSAGE_LENGTH) {
    return `message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters`;
  }
  return input;
}

function spriteErrorResponse(error: unknown): HttpServerResponse.HttpServerResponse {
  if (error instanceof SpriteMachineError) {
    return jsonResponse({ error: error.code, message: error.message, detail: error.detail }, { status: SPRITE_MACHINE_ERROR_STATUS[error.code] });
  }
  // The project clone runs ensureFlyProject, which fails with FlyMachineError('project-failed').
  if (error instanceof FlyMachineError) {
    return jsonResponse({ error: error.code, message: error.message, detail: error.detail }, { status: FLY_MACHINE_ERROR_STATUS[error.code] });
  }
  if (error instanceof MachineLinkError) {
    return jsonResponse({ error: error.code, message: error.message, detail: error.detail }, { status: ERROR_STATUS[error.code] });
  }
  return jsonResponse({ error: 'sprite-failed', message: (error as Error).message }, { status: 500 });
}

export const machinesSpritesRouteLayer = HttpRouter.add(
  'POST',
  '/api/machines/sprites',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (channelOfRequest(request) !== null) {
      return jsonResponse({ error: 'a linked machine cannot start Sprites here' }, { status: 403 });
    }
    const refused = rejectUnsafeDashboardMutationRequest(request);
    if (refused) return refused;
    const input = parseSpriteAddBody(yield* request.text);
    if (typeof input === 'string') return jsonResponse({ error: input }, { status: 400 });
    const outcome = yield* Effect.promise(() => addSpriteMachine(input, { notifyLinksChanged }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ));
    if (!outcome.ok) return spriteErrorResponse(outcome.error);
    const { link, record, conversation } = outcome.value;
    emitActivityEntry({
      source: 'dashboard',
      level: 'info',
      audience: 'feed',
      message: `Added Sprite "${record.label}" (${record.url})${conversation ? ` with conversation ${conversation.name}` : ''}`,
      details: JSON.stringify({ linkId: link.id, environmentId: link.environmentId, spriteName: record.spriteName, projectKey: record.projectKey }),
    });
    return jsonResponse({ link, record, ...(conversation ? { conversation } : {}) }, { status: 201 });
  }),
);
