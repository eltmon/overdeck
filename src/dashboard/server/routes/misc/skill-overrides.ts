/**
 * Per-skill on/off overrides (PAN-3942) and skill pack toggles (PAN-4334).
 *
 *   GET /api/skills/overrides?project=<key>&issue=<id>[&checkUpdates=1]
 *   GET /api/skills/overrides?conversation=<name>[&cwd=<path>][&issue=<id>] (PAN-5347)
 *   PUT /api/skills/overrides  { level, skill | pack | group, enabled: true|false|null, projectKey?, issueId? }
 *   A `group` expands to its member packs (PAN-5683) and writes nothing unless every member is added.
 *
 * Both return `{ project, issue, skills, packs }`: the effective state of
 * every catalog skill and every registered pack for the context. The global
 * context (no project, no issue) also reports `overriddenBelow` (skills) and
 * `packOverriddenBelow` (pack toggles) from projects and issues. Only a GET
 * with `checkUpdates=1` fills `packs[].updateAvailable`, because that runs
 * `git ls-remote`; the PUT response never does.
 *
 * A GET naming `conversation` or `cwd` resolves the conversation's own launch
 * scope and per-conversation overrides instead (PAN-5347 FR-3), so the
 * composer's / menu reflects the same resolution the launcher applies; it
 * never reports `overriddenBelow`.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { listConversationSkillStates } from '../../../../lib/skill-overrides/conversation-scope.js';
import { parsePackGroupOverrideUpdate, setPackGroupOverride } from '../../../../lib/skill-overrides/pack-group-override.js';
import {
  listLowerLevelOverrides,
  listLowerLevelPackOverrides,
  listSkillStates,
  parseSkillOverrideUpdate,
  setSkillOverride,
  SkillOverrideError,
  type SkillOverrideErrorCode,
} from '../../../../lib/skill-overrides/store.js';
import { jsonResponse } from '../../http-helpers.js';
import { readJsonBody } from './shared.js';

const SLOW_REQUEST_MS = 2000;

const STATUS_BY_CODE: Record<SkillOverrideErrorCode, number> = {
  'core-skill': 409,
  'unknown-skill': 404,
  'unknown-pack': 404,
  'unknown-project': 404,
  'unknown-issue': 404,
  'unknown-conversation': 404,
  'bad-request': 400,
  'unknown-group': 404,
  'group-not-added': 409,
};

function errorResponse(error: unknown) {
  if (error instanceof SkillOverrideError) {
    return jsonResponse({ error: error.message, code: error.code }, { status: STATUS_BY_CODE[error.code] });
  }
  console.error('[skill-overrides] request failed:', error);
  return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

async function skillStatesResponseBody(ctx: { projectKey?: string; issueId?: string }, checkUpdates = false) {
  const list = checkUpdates ? await listSkillStates(ctx, { checkUpdates: true }) : await listSkillStates(ctx);
  if (ctx.projectKey || ctx.issueId) return list;
  const [overriddenBelow, packOverriddenBelow] = await Promise.all([listLowerLevelOverrides(), listLowerLevelPackOverrides()]);
  return { ...list, overriddenBelow, packOverriddenBelow };
}

const getSkillOverridesRoute = HttpRouter.add(
  'GET',
  '/api/skills/overrides',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, 'http://localhost');
    const projectKey = url.searchParams.get('project') || undefined;
    const issueId = url.searchParams.get('issue') || undefined;
    const conversationName = url.searchParams.get('conversation') || undefined;
    const cwd = url.searchParams.get('cwd') || undefined;
    const checkUpdates = url.searchParams.get('checkUpdates') === '1';
    return yield* Effect.promise(async () => {
      const started = Date.now();
      try {
        if (conversationName || cwd) {
          return jsonResponse(await listConversationSkillStates({ conversationName, cwd, issueId }));
        }
        return jsonResponse(await skillStatesResponseBody({ projectKey, issueId }, checkUpdates));
      } catch (error) {
        return errorResponse(error);
      } finally {
        const ms = Date.now() - started;
        if (ms >= SLOW_REQUEST_MS) {
          console.warn(
            `[skill-overrides] slow GET level=${issueId ? 'issue' : projectKey ? 'project' : 'global'} project=${projectKey ?? '-'} issue=${issueId ?? '-'} ms=${ms}`,
          );
        }
      }
    });
  }),
);

const putSkillOverridesRoute = HttpRouter.add(
  'PUT',
  '/api/skills/overrides',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    return yield* Effect.promise(async () => {
      try {
        if (body && typeof body === 'object' && !Array.isArray(body) && 'group' in body) {
          const update = parsePackGroupOverrideUpdate(body);
          const result = await setPackGroupOverride(update);
          const list = await skillStatesResponseBody({ projectKey: update.projectKey, issueId: update.issueId });
          return jsonResponse({ ok: true, ...result, ...list });
        }
        const update = parseSkillOverrideUpdate(body);
        const result = await setSkillOverride(update);
        const list = await skillStatesResponseBody({ projectKey: update.projectKey, issueId: update.issueId });
        return jsonResponse({ ok: true, ...result, ...list });
      } catch (error) {
        return errorResponse(error);
      }
    });
  }),
);

export const skillOverridesRouteLayer = Layer.mergeAll(getSkillOverridesRoute, putSkillOverridesRoute);
