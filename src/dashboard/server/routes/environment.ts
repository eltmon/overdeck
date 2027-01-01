/**
 * GET /api/environment — the public environment descriptor (PAN-3762 FR-1, FR-11).
 *
 * Unauthenticated by design: a client reads it before it holds any credential,
 * to learn which machine it is talking to and whether it speaks the same
 * protocol. The body therefore contains no paths, usernames, tokens or secrets
 * (`/api/health` stays separate because it exposes `serverPath`).
 *
 * The identity comes from `environment-id.json` and the machine public key from
 * `machine-key.json` (PAN-4645). A corrupt file answers 503 naming the file; it
 * is never re-minted (see `lib/environment-identity.ts`, `lib/anywhere/machine-key.ts`).
 */
import { arch, platform } from 'node:os';

import { Effect, Schema } from 'effect';
import { HttpRouter } from 'effect/http';
import { ENVIRONMENT_PROTOCOL_VERSION, EnvironmentDescriptor, LINK_PROTOCOL_VERSION } from '@overdeck/contracts';

import { currentAdvertisedEndpoints } from '../../../lib/anywhere/endpoints.js';
import { ensureMachineKey, publicKeyHex } from '../../../lib/anywhere/machine-key.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { versionOnNpm } from '../../../lib/npm-versions.js';
import { jsonResponse } from '../http-helpers.js';
import { WS_UPGRADE_REQUIRES_CREDENTIAL } from '../ws-auth.js';
import { getOverdeckVersion } from './misc/shared.js';


const decodeDescriptor = Schema.decodeUnknownSync(EnvironmentDescriptor);

export async function buildEnvironmentDescriptor(): Promise<EnvironmentDescriptor> {
  const identity = await ensureEnvironmentIdentity();
  const machineKey = await ensureMachineKey();
  const serverVersion = await getOverdeckVersion();
  // PAN-8413: memory only. Pairing and links use this function, so it never asks npm.
  const npmVersion = versionOnNpm(serverVersion);
  return decodeDescriptor({
    descriptorVersion: 1,
    environmentId: identity.environmentId,
    label: identity.label,
    platform: { os: platform(), arch: arch() },
    serverVersion,
    ...(npmVersion ? { npmVersion } : {}),
    protocolVersion: ENVIRONMENT_PROTOCOL_VERSION,
    capabilities: {
      pairing: true,
      deviceSessions: true,
      terminalAuth: WS_UPGRADE_REQUIRES_CREDENTIAL,
      machineLinks: true,
      phoneApp: true,
      connector: true,
      tokenRate: true,
    },
    machineKey: publicKeyHex(machineKey),
    linkProtocol: LINK_PROTOCOL_VERSION,
    endpoints: currentAdvertisedEndpoints(),
  });
}

export const environmentRouteLayer = HttpRouter.add(
  'GET',
  '/api/environment',
  Effect.promise(async () => {
    try {
      return jsonResponse(await buildEnvironmentDescriptor());
    } catch (error) {
      return jsonResponse({ error: (error as Error).message }, 503);
    }
  }),
);
