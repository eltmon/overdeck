/**
 * Browser site-settings routes (PAN-6044, P8 of the browser epic PAN-6035, PRD §5.13).
 *
 * Site permissions, site display and trusted certificates per profile (over `BrowserProfiles`),
 * and the two in-pane answers P8b renders (over `ServerBrowser`): a permission request and a
 * certificate failure. Every route is `admin` until P6; every mutation calls the dashboard
 * mutation guard first.
 *
 *   GET    /api/browser/sites                          ?profile=<id> (default `default`) → BrowserSiteSettings
 *   PUT    /api/browser/sites/permissions              { profileId, origin, permission, decision: 'allow'|'block'|'ask' }
 *   PUT    /api/browser/sites/display                  { profileId, site, zoomPercent?: number|null, appearance?: …|null }
 *   DELETE /api/browser/sites/certificates/:id         → { reloadedTabs }
 *   POST   /api/browser/tabs/:tabId/permission         { requestId, decision: 'allow'|'block'|'dismiss', remember } → snapshot
 *   POST   /api/browser/tabs/:tabId/certificate/trust  { origin, fingerprint256 } → snapshot
 *
 * `decision: 'ask'` deletes the stored decision; a display write with both values null deletes
 * the row. Errors: 400 bad_request / invalid_site, 404 profile_not_found / certificate_not_found,
 * 409 request_not_pending / certificate_not_trustable / certificate_changed (the tab's current
 * failure is not the certificate the request names: the operator must see the new details first).
 */
import type { BrowserAppearance } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { BrowserProfiles, BrowserSiteInputError, type BrowserProfilesError } from '../../../lib/browser/profiles.js';
import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, browserErrorResponse, guardedBody, tabIdParam } from './browser.js';
import { answerProfiles, browserProfilesErrorResponse } from './browser-profiles.js';
import { httpHandler } from './http-handler.js';

const APPEARANCES: ReadonlyArray<BrowserAppearance> = ['system', 'light', 'dark'];

/** Site input errors answer 400 invalid_site; everything else as the profile routes do. */
const answerSites = <A, R>(effect: Effect.Effect<A, BrowserProfilesError, R>) =>
  effect.pipe(
    Effect.map((value) => jsonResponse(value)),
    Effect.catch((error: BrowserProfilesError) =>
      Effect.succeed(
        error instanceof BrowserSiteInputError
          ? jsonResponse({ error: 'invalid_site', message: error.message }, { status: 400 })
          : browserProfilesErrorResponse(error),
      ),
    ),
  );

const getSitesRoute = HttpRouter.add(
  'GET',
  '/api/browser/sites',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const profileId = new URL(request.url, 'http://localhost').searchParams.get('profile') || 'default';
    const profiles = yield* BrowserProfiles;
    return yield* answerSites(profiles.siteSettings(profileId));
  })),
);

const putPermissionRoute = HttpRouter.add(
  'PUT',
  '/api/browser/sites/permissions',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const { profileId, origin, permission, decision } = body;
    if (typeof profileId !== 'string' || typeof origin !== 'string' || typeof permission !== 'string') {
      return badRequest('profileId, origin and permission are required.');
    }
    if (decision !== 'allow' && decision !== 'block' && decision !== 'ask') return badRequest("decision must be 'allow', 'block' or 'ask'.");
    const profiles = yield* BrowserProfiles;
    return yield* answerSites(profiles.setSitePermission({ profileId, origin, permission, decision }));
  })),
);

const putDisplayRoute = HttpRouter.add(
  'PUT',
  '/api/browser/sites/display',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const { profileId, site, zoomPercent, appearance } = body;
    if (typeof profileId !== 'string' || typeof site !== 'string') return badRequest('profileId and site are required.');
    if (zoomPercent !== undefined && zoomPercent !== null && (typeof zoomPercent !== 'number' || !Number.isFinite(zoomPercent))) {
      return badRequest('zoomPercent must be a number or null.');
    }
    if (appearance !== undefined && appearance !== null && !APPEARANCES.includes(appearance as BrowserAppearance)) {
      return badRequest("appearance must be 'system', 'light', 'dark' or null.");
    }
    const profiles = yield* BrowserProfiles;
    return yield* answerSites(
      profiles.setSiteDisplay({
        profileId,
        site,
        ...(zoomPercent === undefined ? {} : { zoomPercent: zoomPercent as number | null }),
        ...(appearance === undefined ? {} : { appearance: appearance as BrowserAppearance | null }),
      }),
    );
  })),
);

const forgetCertificateRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/sites/certificates/:id',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const profiles = yield* BrowserProfiles;
    return yield* answerProfiles(profiles.forgetCertificate(id));
  })),
);

const answerPermissionRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/permission',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const { requestId, decision, remember } = body;
    if (typeof requestId !== 'string' || requestId === '') return badRequest('requestId is required.');
    if (decision !== 'allow' && decision !== 'block' && decision !== 'dismiss') {
      return badRequest("decision must be 'allow', 'block' or 'dismiss'.");
    }
    if (remember !== undefined && typeof remember !== 'boolean') return badRequest('remember must be true or false.');
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* browser.answerPermission(tabId, requestId, decision, remember === true).pipe(
      Effect.map((snapshot) => jsonResponse(snapshot)),
      Effect.catch((error) => Effect.succeed(browserErrorResponse(error))),
    );
  })),
);

const trustCertificateRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/certificate/trust',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const { origin, fingerprint256 } = body;
    if (typeof origin !== 'string' || origin === '' || typeof fingerprint256 !== 'string' || !/^[0-9a-fA-F:]{64,95}$/.test(fingerprint256)) {
      return badRequest('origin and fingerprint256 (the certificate you were shown) are required.');
    }
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* browser.trustCertificate(tabId, { origin, fingerprint256 }).pipe(
      Effect.map((snapshot) => jsonResponse(snapshot)),
      Effect.catch((error) => Effect.succeed(browserErrorResponse(error))),
    );
  })),
);

export const browserSitesRouteLayer = Layer.mergeAll(
  getSitesRoute,
  putPermissionRoute,
  putDisplayRoute,
  forgetCertificateRoute,
  answerPermissionRoute,
  trustCertificateRoute,
);
