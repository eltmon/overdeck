/**
 * Saved-password import routes (PAN-6046, PRD WI-15, §5.7, D-11). Person-only and guarded like the
 * other password routes (routes/browser-passwords.ts):
 *
 *   GET  /api/browser/passwords/import/sources                → { machine, sources: [{ sourceId, name, profiles }] }
 *   POST /api/browser/passwords/:profileId/import/browser     { sourceId, profileDirectory } → { ok: true, summary }
 *   POST /api/browser/passwords/:profileId/import/csv         { fileName, text } (text ≤ 1 MiB) → { ok: true, summary }
 *
 * A browser read that fails answers 409 `import_failed { reason, message }` with the §5.11 copy; a
 * CSV file answers 400 `too_large`, `too_many_rows`, `missing_columns` or `malformed_csv`. No answer
 * carries an imported password.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { BROWSER_PASSWORD_CSV_MAX_BYTES } from '../../../lib/browser/passwords/csv-import.js';
import { BrowserPasswords } from '../../../lib/browser/passwords/service.js';
import { badRequest, guardedBody } from './browser.js';
import { answer, person } from './browser-passwords.js';
import { httpHandler } from './http-handler.js';
import { jsonResponse } from '../http-helpers.js';

const profileIdParam = Effect.map(HttpRouter.params, (values) => values['profileId'] ?? '');

const sourcesRoute = HttpRouter.add(
  'GET',
  '/api/browser/passwords/import/sources',
  httpHandler(
    Effect.gen(function* () {
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const service = yield* BrowserPasswords;
      return yield* answer(service.importSources);
    }),
  ),
);

const browserRoute = HttpRouter.add(
  'POST',
  '/api/browser/passwords/:profileId/import/browser',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard, body } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const { sourceId, profileDirectory } = body;
      if (typeof sourceId !== 'string' || typeof profileDirectory !== 'string' || !sourceId || !profileDirectory) {
        return badRequest('Send { sourceId, profileDirectory }.');
      }
      const profileId = yield* profileIdParam;
      const service = yield* BrowserPasswords;
      return yield* answer(service.importBrowser(profileId, { sourceId, profileDirectory }));
    }),
  ),
);

const csvRoute = HttpRouter.add(
  'POST',
  '/api/browser/passwords/:profileId/import/csv',
  httpHandler(
    Effect.gen(function* () {
      const { rejection: guard, body } = yield* guardedBody;
      if (guard) return guard;
      const { rejection } = yield* person;
      if (rejection) return rejection;
      const { fileName, text } = body;
      if (typeof fileName !== 'string' || typeof text !== 'string') return badRequest('Send { fileName, text }.');
      if (Buffer.byteLength(text, 'utf8') > BROWSER_PASSWORD_CSV_MAX_BYTES) {
        return jsonResponse({ error: 'too_large', message: 'The file is larger than 1 MB.' }, { status: 400 });
      }
      const profileId = yield* profileIdParam;
      const service = yield* BrowserPasswords;
      return yield* answer(service.importCsv(profileId, { fileName, text }));
    }),
  ),
);

export const browserPasswordImportRouteLayer = Layer.mergeAll(sourcesRoute, browserRoute, csvRoute);
