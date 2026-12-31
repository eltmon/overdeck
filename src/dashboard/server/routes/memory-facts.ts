/**
 * `GET /api/memory/facts?project=<key>` (PAN-7923): the active curated facts of the project,
 * operator and machine stores, each with links to its evidence and whether that changed.
 * Without `project` only the last two; an unknown key is 404. Read-only. `botFacts` are what the operator shared about the
 * project through managed bots (PAN-8189); a private note of a bot is never here.
 *
 * Not in `route-scopes.ts`, so it needs `admin`: no agent token and no linked machine reads
 * the operator's facts through it.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { MemoryFactsResponse } from '@overdeck/contracts';

import { citationView, newCitationReads } from '../../../lib/memory/facts/citation-links.js';
import {
  isActiveFact,
  machineMemoryDir,
  projectMemoryDir,
  readMemoryFactsSync,
  userMemoryDir,
  type MemoryFactScope,
} from '../../../lib/memory/facts/store.js';
import { resolveCheckoutRoot } from '../../../lib/pan-dir/paths.js';
import { getProjectSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { sharedManagedBotFacts } from '../services/managed-bots/memory-storage.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

async function readStore(scope: MemoryFactScope, dir: string, checkoutRoot: string | null): Promise<MemoryFactsResponse['stores'][number]> {
  const reads = newCitationReads();
  const facts = readMemoryFactsSync(dir, scope).facts.filter(isActiveFact);
  return {
    scope,
    facts: await Promise.all(facts.map(async ({ id, type, description, citations }) => ({
      id,
      type,
      description,
      citations: await Promise.all(citations.map((citation) => citationView(checkoutRoot, citation, reads))),
    }))),
  };
}

export async function handleMemoryFacts(projectKey: string | null): Promise<HttpServerResponse.HttpServerResponse> {
  const stores: Promise<MemoryFactsResponse['stores'][number]>[] = [];
  if (projectKey) {
    const project = getProjectSync(projectKey);
    if (!project) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
    stores.push(readStore('project', projectMemoryDir(project.path), resolveCheckoutRoot(project.path)));
  }
  stores.push(readStore('user', userMemoryDir(), null), readStore('machine', machineMemoryDir(), null));
  const botFacts = projectKey ? await sharedManagedBotFacts(projectKey) : [];
  const response: MemoryFactsResponse = { stores: await Promise.all(stores), ...(botFacts.length > 0 ? { botFacts } : {}) };
  return jsonResponse(response);
}

export const memoryFactsRouteLayer = HttpRouter.add(
  'GET',
  '/api/memory/facts',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const project = new URL(request.url, 'http://local').searchParams.get('project');
    return yield* Effect.promise(() => handleMemoryFacts(project));
  })),
);
