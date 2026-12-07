/**
 * Agent browser observe and environment routes (PAN-6043, P7 of the browser epic PAN-6035, PRD
 * §5.12). Built on P6's `agentRoute`, so every route has the same mutation guard, caller
 * resolution, access gate, schema-decoded body and error codes as `browser-agent.ts`; each one
 * calls its feature module with the runtime's `observe` seam.
 *
 *   POST /api/browser/agent/console     read:state   browser_console
 *   POST /api/browser/agent/network     read:state   browser_network
 *   POST /api/browser/agent/capture     tell         browser_capture (HAR)
 *   POST /api/browser/agent/intercept   tell         browser_intercept
 *   POST /api/browser/agent/emulate     tell         browser_emulate
 *   POST /api/browser/agent/cookies     tell         browser_cookies
 *   POST /api/browser/agent/storage     tell         browser_storage
 *   POST /api/browser/agent/clipboard   tell         browser_clipboard
 *   POST /api/browser/agent/pdf         read:state   browser_pdf
 *   POST /api/browser/agent/download    tell         browser_download
 *   POST /api/browser/agent/recording   tell         browser_record
 *
 * Importing this module also fills the claim-end lists (D-17): the environment enders run when a
 * person takes control, and every ender when the claim that set them up ends.
 */
import {
  BrowserCaptureInput,
  BrowserClipboardInput,
  BrowserConsoleInput,
  BrowserCookiesInput,
  BrowserDownloadInput,
  BrowserEmulateInput,
  BrowserInterceptInput,
  BrowserNetworkInput,
  BrowserPdfInput,
  BrowserRecordInput,
  BrowserStorageInput,
} from '@overdeck/contracts';
import { Layer } from 'effect';
import type { HttpRouter } from 'effect/unstable/http';

import { clipboard } from '../../../lib/browser/agent-clipboard.js';
import { cookies } from '../../../lib/browser/agent-cookies.js';
import { endCredentials } from '../../../lib/browser/agent-credentials.js';
import { download } from '../../../lib/browser/agent-download.js';
import { emulate, endEnvironment } from '../../../lib/browser/agent-environment.js';
import { endHar, harCapture } from '../../../lib/browser/agent-har.js';
import { endIntercept, intercept } from '../../../lib/browser/agent-intercept.js';
import { readConsole, readNetwork } from '../../../lib/browser/agent-logs.js';
import { ENVIRONMENT_ENDERS, OBSERVATION_ENDERS } from '../../../lib/browser/agent-observe-end.js';
import { savePdf } from '../../../lib/browser/agent-pdf.js';
import { endRecording, record } from '../../../lib/browser/agent-recording.js';
import { webStorage } from '../../../lib/browser/agent-web-storage.js';
import { agentRoute, decode, json, type BrowserAgentRouteDeps, type Operation, browserAgentRouteDeps } from './browser-agent.js';

if (ENVIRONMENT_ENDERS.length === 0) ENVIRONMENT_ENDERS.push(endEnvironment, endCredentials, endIntercept);
if (OBSERVATION_ENDERS.length === 0) OBSERVATION_ENDERS.push(endHar, endRecording);

const OBSERVE_OPERATIONS: ReadonlyArray<readonly [HttpRouter.PathInput, Operation]> = [
  ['/api/browser/agent/console', async ({ caller, runtime, body }) => json(await readConsole(runtime.observe, caller, decode(BrowserConsoleInput, body)))],
  ['/api/browser/agent/network', async ({ caller, runtime, body }) => json(await readNetwork(runtime.observe, caller, decode(BrowserNetworkInput, body)))],
  ['/api/browser/agent/capture', async ({ caller, runtime, body }) => json(await harCapture(runtime.observe, caller, decode(BrowserCaptureInput, body)))],
  ['/api/browser/agent/intercept', async ({ caller, runtime, body }) => json(await intercept(runtime.observe, caller, decode(BrowserInterceptInput, body)))],
  ['/api/browser/agent/emulate', async ({ caller, runtime, body }) => json(await emulate(runtime.observe, caller, decode(BrowserEmulateInput, body)))],
  ['/api/browser/agent/cookies', async ({ caller, runtime, body }) => json(await cookies(runtime.observe, caller, decode(BrowserCookiesInput, body)))],
  ['/api/browser/agent/storage', async ({ caller, runtime, body }) => json(await webStorage(runtime.observe, caller, decode(BrowserStorageInput, body)))],
  ['/api/browser/agent/clipboard', async ({ caller, runtime, body }) => json(await clipboard(runtime.observe, caller, decode(BrowserClipboardInput, body)))],
  ['/api/browser/agent/pdf', async ({ caller, runtime, body }) => json(await savePdf(runtime.observe, caller, decode(BrowserPdfInput, body)))],
  ['/api/browser/agent/download', async ({ caller, runtime, body }) => json(await download(runtime.observe, caller, decode(BrowserDownloadInput, body)))],
  ['/api/browser/agent/recording', async ({ caller, runtime, body }) => json(await record(runtime.observe, caller, decode(BrowserRecordInput, body)))],
];

/** The observe routes; tests pass their own credential and dependency seams. */
export function makeBrowserAgentObserveRouteLayer(deps: BrowserAgentRouteDeps = browserAgentRouteDeps) {
  const [first, ...rest] = OBSERVE_OPERATIONS.map(([path, operation]) => agentRoute('POST', path, operation, deps));
  return Layer.mergeAll(first!, ...rest);
}

export const browserAgentObserveRouteLayer = makeBrowserAgentObserveRouteLayer();
