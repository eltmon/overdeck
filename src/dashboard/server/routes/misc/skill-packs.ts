/**
 * Known skill packs for the dashboard (PAN-5540).
 *
 *   GET  /api/skills/packs/available            → { packs, groups, notes }
 *   GET  /api/skills/packs/available?q=<text>   → { packs (each with skills), groups, notes } (PAN-6152)
 *   POST /api/skills/packs/preview  { id }       → 200 { preview }
 *   POST /api/skills/packs          { id, commit } → 201 { added: true, preview }
 *   PUT  /api/skills/packs/key      { id, key }  → { id, apiKey: { label, getKeyUrl, saved } } (PAN-7837)
 *
 * GET returns `listAvailablePacks`: every known pack and pack group, what is added, and which the
 * dashboard may add. Preview fetches and extracts a dashboard-addable known pack without registering
 * it; add registers it through `addPack` only when its ref still resolves to the previewed commit
 * (D-2). The bodies accept a known pack id (and the commit) only, never a url, ref or adapter (FR-6).
 * With `q` (PAN-6152 D-5), GET filters the listing by pack id, name, author, alias or skill and adds
 * each returned pack's matching `pack/skill` ids (`searchAvailablePacks`); `q` over 200 chars is 400.
 * `notes` names the tools that have no pack yet (PAN-7837); `q` filters them by name.
 *
 * PUT saves the API key of a known pack's server; an empty `key` deletes it. No answer ever holds the key.
 * Preview and add answers carry `preview.apiKey` for a pack that needs one.
 *
 * ROUTE_SCOPES (PAN-5683): GET needs read:state; preview and add need operate, so agent tokens reach them
 * through the MCP tools preview_skill_pack and add_skill_pack. PUT key has no row, so it needs admin: no agent token saves a key.
 * Errors answer `{ error, code }`.
 */
import { isEditedSecretMask, isSecretMask } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { listPackCatalog } from '../../../../lib/skill-overrides/catalog.js';
import { searchAvailablePacks } from '../../../../lib/skill-overrides/pack-search.js';
import { CORE_SKILLS } from '../../../../lib/skill-overrides/resolve.js';
import {
  addKnownPack,
  KnownPackError,
  listAvailablePacks,
  previewKnownPack,
  serializePackPreview,
  type KnownPackErrorCode,
} from '../../../../lib/skill-packs/known.js';
import {
  PackApiKeyError,
  packApiKeyState,
  savePackApiKey,
} from '../../../../lib/skill-packs/pack-api-key.js';
import { PACK_ID_PATTERN, PackSourceError, type PackPreview, type PackSourceErrorCode } from '../../../../lib/skill-packs/sources.js';
import { jsonResponse } from '../../http-helpers.js';
import { readJsonBody } from './shared.js';

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const MAX_QUERY_LENGTH = 200;
const FORBIDDEN_KEYS = ['url', 'ref', 'adapter'] as const;

const KNOWN_PACK_STATUS: Record<KnownPackErrorCode, number> = {
  'bad-request': 400,
  'unknown-pack': 404,
  'not-addable': 422,
  busy: 409,
  'commit-changed': 409,
};

const PACK_SOURCE_STATUS: Record<PackSourceErrorCode, number> = {
  exists: 409,
  'bad-id': 400,
  'unknown-pack': 404,
  git: 502,
  render: 500,
  'no-packages': 422,
};

function errorResponse(error: unknown) {
  if (error instanceof KnownPackError) {
    return jsonResponse({ error: error.message, code: error.code }, { status: KNOWN_PACK_STATUS[error.code] });
  }
  if (error instanceof PackSourceError) {
    return jsonResponse({ error: error.message, code: error.code }, { status: PACK_SOURCE_STATUS[error.code] });
  }
  if (error instanceof PackApiKeyError) {
    return jsonResponse({ error: error.message, code: error.code }, { status: error.code === 'no-key-slot' ? 404 : 400 });
  }
  console.error('[skill-packs] request failed:', error);
  return jsonResponse({ error: error instanceof Error ? error.message : String(error), code: 'internal' }, { status: 500 });
}

const badRequest = (message: string) => new KnownPackError('bad-request', message);

/** FR-6: `{ id }` naming a pack id, with no url, ref or adapter key. */
function parsePackId(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('body must be a JSON object');
  const record = body as Record<string, unknown>;
  if (FORBIDDEN_KEYS.some((key) => key in record)) throw badRequest('only a known pack id is accepted');
  const { id } = record;
  if (typeof id !== 'string' || !PACK_ID_PATTERN.test(id)) throw badRequest('id must be a pack id');
  return id;
}

function parseAddBody(body: unknown): { id: string; commit: string } {
  const id = parsePackId(body);
  const { commit } = body as Record<string, unknown>;
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) throw badRequest('commit must be the previewed 40-hex commit');
  return { id, commit };
}

/** The preview as the dialog shows it, with the key state of a pack whose server needs a key (PAN-7837). */
async function previewDto(preview: PackPreview) {
  const apiKey = await packApiKeyState(preview.id);
  return { ...serializePackPreview(preview), ...(apiKey ? { apiKey } : {}) };
}

const getAvailableRoute = HttpRouter.add(
  'GET',
  '/api/skills/packs/available',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, 'http://localhost').searchParams.get('q')?.trim() ?? '';
    return yield* Effect.promise(async () => {
      try {
        if (query.length > MAX_QUERY_LENGTH) throw badRequest('q is too long');
        if (!query) return jsonResponse(await listAvailablePacks());
        const [listing, catalog] = await Promise.all([listAvailablePacks(), listPackCatalog()]);
        return jsonResponse(searchAvailablePacks(listing, catalog, query));
      } catch (error) {
        return errorResponse(error);
      }
    });
  }),
);

const previewRoute = HttpRouter.add(
  'POST',
  '/api/skills/packs/preview',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    return yield* Effect.promise(async () => {
      try {
        const preview = await previewKnownPack(parsePackId(body), CORE_SKILLS);
        return jsonResponse({ preview: await previewDto(preview) });
      } catch (error) {
        return errorResponse(error);
      }
    });
  }),
);

const addRoute = HttpRouter.add(
  'POST',
  '/api/skills/packs',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    return yield* Effect.promise(async () => {
      try {
        const { id, commit } = parseAddBody(body);
        const preview = await addKnownPack(id, commit, CORE_SKILLS);
        return jsonResponse({ added: true, preview: await previewDto(preview) }, { status: 201 });
      } catch (error) {
        return errorResponse(error);
      }
    });
  }),
);

const putKeyRoute = HttpRouter.add(
  'PUT',
  '/api/skills/packs/key',
  Effect.gen(function* () {
    const body = yield* readJsonBody;
    return yield* Effect.promise(async () => {
      try {
        const id = parsePackId(body);
        const { key } = body as Record<string, unknown>;
        if (typeof key !== 'string') throw badRequest('key must be a string; an empty key deletes the saved one');
        // The mask stands for the saved key: unchanged it saves nothing, edited it is no key at all (PAN-5695).
        if (isEditedSecretMask(key)) throw badRequest('clear the field and enter the whole API key');
        const apiKey = isSecretMask(key) ? await packApiKeyState(id) : await savePackApiKey(id, key);
        if (!apiKey) throw new PackApiKeyError('no-key-slot', `pack ${id} needs no API key`);
        return jsonResponse({ id, apiKey });
      } catch (error) {
        return errorResponse(error);
      }
    });
  }),
);

export const skillPacksRouteLayer = Layer.mergeAll(getAvailableRoute, previewRoute, addRoute, putKeyRoute);
