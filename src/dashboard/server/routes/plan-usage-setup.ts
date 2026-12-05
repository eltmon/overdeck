/**
 * PAN-6055 (WI-17, D-3, D-16, D-18): Settings → Usage setup routes, kept out
 * of `routes/plan-usage.ts`.
 *
 * - `GET /api/plan-usage/setup`: each provider's usage access and whether its
 *   key is saved, each hub/HTTP source with its own status, and the z.ai
 *   site. Never a credential value.
 * - `PUT /api/plan-usage/access/:provider` `{ access }`: Allow / Don't allow.
 * - `PUT|DELETE /api/plan-usage/credentials/:id` `{ value }`: a provider's key
 *   in the usage credential store; saving one also allows that provider's
 *   usage access (typing the key is the consent, D-4).
 * - `POST /api/plan-usage/sources` `{ kind, url, label?, secret? }` and
 *   `DELETE /api/plan-usage/sources/:id`: hubs and HTTP quota sources. The
 *   secret is written before the config entry is added and removed after it
 *   is dropped, so the config never names a source whose secret is missing
 *   by our doing.
 *
 * All are admin-only: none is in ROUTE_SCOPES, so the unlisted default
 * applies. Every mutating route also needs the internal token or a trusted
 * Origin, and refuses a body over 8 KiB. After a change the route makes the
 * affected unit due and waits (at most 20 s) for its read, so the answer and
 * the widget already show the change.
 */
import { randomUUID } from 'node:crypto';
import {
  type PlanUsageSetup,
  type PlanUsageSetupProvider,
  type PlanUsageSetupSource,
} from '@overdeck/contracts';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { CLIPROXY_PORT } from '../../../lib/cliproxy.js';
import { resolveUsageAccess } from '../../../lib/plan-usage/access.js';
import { PLAN_USAGE_MAX_SOURCES, readPlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { updatePlanUsageServerConfig } from '../../../lib/plan-usage/config-write.js';
import { deleteUsageCredential, hasUsageCredential, writeUsageCredential } from '../../../lib/plan-usage/credentials.js';
import { isUsageProviderId, PLAN_USAGE_PROVIDER_TABLE } from '../../../lib/plan-usage/providers.js';
import { validateSourceUrl } from '../../../lib/plan-usage/source-url.js';
import { jsonResponse } from '../http-helpers.js';
import { getPlanUsageSourceStatus } from '../services/plan-usage-collectors.js';
import { markPlanUsageDue, refreshPlanUsage } from '../services/plan-usage-service.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

export const PLAN_USAGE_SETUP_MAX_BODY_BYTES = 8 * 1024;
const REFRESH_WAIT_MS = 20_000;

const AccessBody = Schema.Struct({ access: Schema.Literals(['allowed', 'denied']) });
const CredentialBody = Schema.Struct({ value: Schema.String });
const SourceBody = Schema.Struct({
  kind: Schema.Literals(['hub', 'http']),
  url: Schema.String,
  label: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.String),
});

/** Provider key ids the credentials route accepts (a source's secret goes through the sources route). */
const CREDENTIAL_PROVIDERS = new Map(
  PLAN_USAGE_PROVIDER_TABLE.flatMap((row) => (row.credential ? [[row.credential.id, row.id] as const] : [])),
);

export async function planUsageSetup(): Promise<PlanUsageSetup> {
  const config = readPlanUsageConfig();
  const providers = await Promise.all(PLAN_USAGE_PROVIDER_TABLE.map(async (row): Promise<PlanUsageSetupProvider> => ({
    id: row.id,
    name: row.name,
    launchedByOverdeck: row.launchedByOverdeck,
    defaultAccess: row.defaultAccess,
    access: resolveUsageAccess(row.id, config),
    localRead: row.localRead,
    reads: row.reads,
    credential: row.credential ? { ...row.credential, set: await hasUsageCredential(row.credential.id) } : null,
  })));
  const sources = await Promise.all(config.sources.map(async (source): Promise<PlanUsageSetupSource> => ({
    id: source.id,
    kind: source.kind,
    url: source.url,
    label: source.label,
    secretSet: await hasUsageCredential(`source-${source.id}`),
    ...getPlanUsageSourceStatus(source.id),
  })));
  return { providers, sources, zaiSite: config.zaiSite };
}

/** Make `target` due and wait (bounded) for the refresh that reads it (D-18). */
async function readNow(target: { provider: string } | { sourceId: string } | null): Promise<void> {
  if (target) markPlanUsageDue(target);
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    handle = setTimeout(() => resolve(null), REFRESH_WAIT_MS);
  });
  try {
    await Promise.race([refreshPlanUsage({ manual: false }).catch(() => null), timeout]);
  } finally {
    clearTimeout(handle);
  }
}

/** The internal token, or a trusted Origin; null when allowed, else the 403 response. */
function refuseUntrusted(request: HttpServerRequest.HttpServerRequest) {
  if (hasInternalToken(request.headers as HeaderMap)) return null;
  const originCheck = validateOrigin(request);
  return originCheck.ok ? null : jsonResponse({ error: originCheck.error }, { status: 403 });
}

type BodyResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

function readBody<T>(schema: Schema.Codec<T>) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const declared = Number(request.headers['content-length'] ?? 0);
    const tooLarge: BodyResult<T> = { ok: false, status: 413, error: `body exceeds ${PLAN_USAGE_SETUP_MAX_BODY_BYTES} bytes` };
    if (Number.isFinite(declared) && declared > PLAN_USAGE_SETUP_MAX_BODY_BYTES) return tooLarge;
    const text = yield* request.text;
    if (Buffer.byteLength(text, 'utf8') > PLAN_USAGE_SETUP_MAX_BODY_BYTES) return tooLarge;
    try {
      return { ok: true, value: Schema.decodeUnknownSync(schema)(JSON.parse(text)) } as BodyResult<T>;
    } catch {
      return { ok: false, status: 400, error: 'invalid request body' } as BodyResult<T>;
    }
  });
}

/** True when `url` is the local CLIProxy, which the pool unit already reads. */
function isLocalCliproxy(url: string): boolean {
  const parsed = new URL(url);
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\./.test(parsed.hostname);
  return loopback && parsed.port === String(CLIPROXY_PORT);
}

function respondSetup() {
  return Effect.promise(planUsageSetup).pipe(Effect.map((setup) => jsonResponse(setup)));
}

const getSetupRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/setup',
  httpHandler(respondSetup()),
);

const putAccessRoute = HttpRouter.add(
  'PUT',
  '/api/plan-usage/access/:provider',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUntrusted(request);
    if (refused) return refused;
    const provider = (yield* HttpRouter.params)['provider'] ?? '';
    if (!isUsageProviderId(provider)) return jsonResponse({ error: 'unknown provider' }, { status: 404 });
    const body = yield* readBody(AccessBody);
    if (!body.ok) return jsonResponse({ error: body.error }, { status: body.status });
    yield* Effect.promise(() => updatePlanUsageServerConfig((usage) => {
      usage.access[provider] = body.value.access;
    }));
    yield* Effect.promise(() => readNow({ provider }));
    return yield* respondSetup();
  })),
);

const putCredentialRoute = HttpRouter.add(
  'PUT',
  '/api/plan-usage/credentials/:id',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUntrusted(request);
    if (refused) return refused;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const provider = CREDENTIAL_PROVIDERS.get(id);
    if (!provider) return jsonResponse({ error: 'unknown credential' }, { status: 404 });
    const body = yield* readBody(CredentialBody);
    if (!body.ok) return jsonResponse({ error: body.error }, { status: body.status });
    const written = yield* Effect.promise(() => writeUsageCredential(id, body.value.value.trim()).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : 'could not save the key'),
    ));
    if (written !== null) return jsonResponse({ error: written }, { status: 400 });
    yield* Effect.promise(() => updatePlanUsageServerConfig((usage) => {
      usage.access[provider] = 'allowed';
    }));
    yield* Effect.promise(() => readNow({ provider }));
    return yield* respondSetup();
  })),
);

const deleteCredentialRoute = HttpRouter.add(
  'DELETE',
  '/api/plan-usage/credentials/:id',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUntrusted(request);
    if (refused) return refused;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const provider = CREDENTIAL_PROVIDERS.get(id);
    if (!provider) return jsonResponse({ error: 'unknown credential' }, { status: 404 });
    yield* Effect.promise(() => deleteUsageCredential(id));
    yield* Effect.promise(() => readNow({ provider }));
    return yield* respondSetup();
  })),
);

const postSourceRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/sources',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUntrusted(request);
    if (refused) return refused;
    const body = yield* readBody(SourceBody);
    if (!body.ok) return jsonResponse({ error: body.error }, { status: body.status });
    const { kind, label } = body.value;
    const secret = body.value.secret?.trim() ?? '';
    const checked = validateSourceUrl(body.value.url);
    if (!checked.ok) return jsonResponse({ error: checked.error }, { status: 400 });
    if (kind === 'hub' && isLocalCliproxy(checked.url)) {
      return jsonResponse({ error: 'The local CLIProxy is already read' }, { status: 400 });
    }
    if (kind === 'hub' && secret === '') return jsonResponse({ error: 'Management key is required' }, { status: 400 });
    if (readPlanUsageConfig().sources.length >= PLAN_USAGE_MAX_SOURCES) {
      return jsonResponse({ error: `At most ${PLAN_USAGE_MAX_SOURCES} sources` }, { status: 400 });
    }
    const id = randomUUID().replace(/-/g, '').slice(0, 8);
    if (secret !== '') {
      const written = yield* Effect.promise(() => writeUsageCredential(`source-${id}`, secret).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : 'could not save the secret'),
      ));
      if (written !== null) return jsonResponse({ error: written }, { status: 400 });
    }
    const trimmedLabel = label?.trim() ? label.trim().slice(0, 80) : undefined;
    yield* Effect.promise(() => updatePlanUsageServerConfig((usage) => {
      usage.sources.push({ id, kind, url: checked.url, ...(trimmedLabel ? { label: trimmedLabel } : {}) });
    }));
    yield* Effect.promise(() => readNow({ sourceId: id }));
    return yield* respondSetup();
  })),
);

const deleteSourceRoute = HttpRouter.add(
  'DELETE',
  '/api/plan-usage/sources/:id',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuseUntrusted(request);
    if (refused) return refused;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    if (!readPlanUsageConfig().sources.some((source) => source.id === id)) {
      return jsonResponse({ error: 'unknown source' }, { status: 404 });
    }
    yield* Effect.promise(() => updatePlanUsageServerConfig((usage) => {
      usage.sources = usage.sources.filter((source) => source.id !== id);
    }));
    yield* Effect.promise(() => deleteUsageCredential(`source-${id}`));
    yield* Effect.promise(() => readNow(null));
    return yield* respondSetup();
  })),
);

export const planUsageSetupRouteLayer = Layer.mergeAll(
  getSetupRoute,
  putAccessRoute,
  putCredentialRoute,
  deleteCredentialRoute,
  postSourceRoute,
  deleteSourceRoute,
);
