/**
 * `GET /api/conversations/:name/preview-ports` (PAN-4650 WI-17, D-4650-17).
 *
 * The dev-server ports a linked machine may want to preview for a
 * conversation: the ports `assignPort` gave the conversation's workspace
 * (`<projectRoot>/.<name>-ports`, the line whose folder is the workspace
 * folder) and the `port` of each service in the project's workspace config.
 * The operator can type any other port; the forward itself enforces the
 * denylist. Scope `read:conversations`.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { listPreviewPorts } from '../../../lib/browser/dev-servers/configured-ports.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';

const previewPortsRoute = HttpRouter.add(
  'GET',
  '/api/conversations/:name/preview-ports',
  Effect.gen(function* () {
    const name = decodeURIComponent((yield* HttpRouter.params)['name'] ?? '');
    const conv = getConversationByName(name);
    if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    const ports = yield* Effect.promise(async () => listPreviewPorts(conv.cwd, await listProjectsAsync()));
    return jsonResponse({ ports });
  }),
);

export const conversationPreviewPortsRouteLayer = Layer.mergeAll(previewPortsRoute);
