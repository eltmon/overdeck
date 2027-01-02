import { jsonResponse } from "../http-helpers.js";
import { httpHandler } from "./http-handler.js";
/**
 * Prerequisite route module — lazy tool checking and installation
 *
 * Endpoints:
 *   GET  /api/prereqs             — list all features and their tool status
 *   GET  /api/prereqs/:feature    — check which tools are missing for a feature
 *   POST /api/prereqs/install     — install a specific tool by name
 *   GET  /api/prereqs/installs          — the Get set up card's install jobs (PAN-6557)
 *   POST /api/prereqs/installs/:target  — start one of them
 *   GET  /api/prereqs/ollama            — Ollama and the models that the settings name (PAN-8471)
 *   POST /api/prereqs/file-watchers     — raise the file-watcher limit of this computer (PAN-8471)
 *   POST /api/prereqs/terminals/:id     — open a sign-in or setup terminal of the fixed table (PAN-8103)
 */

import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  PREREQ_REGISTRY,
  INSTALLABLE_TOOLS,
  isToolInstalled,
  installTool,
  type PrereqFeature,
  type PrereqTool,
} from "../../../lib/prereqs/registry.js";
import { readOllamaSetup } from "../../../lib/ollama-setup.js";
import { isLoopbackOrigin } from "../../../lib/remote-access/loopback.js";
import { SETUP_INSTALL_TARGETS, type SetupInstaller } from "../../../lib/setup-installer.js";
import { raiseWatchLimit } from "../../../lib/system-health/watch-limit.js";
import { sharedSetupInstaller } from "../services/setup-installs.js";
import { openSetupTerminal, SETUP_TERMINALS } from "../services/setup-terminals.js";
import { isLoopbackPeer, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from "./dashboard-auth.js";

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
});

// ─── Route: GET /api/prereqs ──────────────────────────────────────────────────

const listPrereqsRoute = HttpRouter.add(
  "GET",
  "/api/prereqs",
  httpHandler(
    Effect.gen(function* () {
      const features = Object.entries(PREREQ_REGISTRY).map(
        ([feature, tools]) => ({
          feature,
          tools,
        })
      );
      return jsonResponse({ features, installable: INSTALLABLE_TOOLS });
    })
  )
);

// ─── Route: GET /api/prereqs/:feature ─────────────────────────────────────────

const checkFeatureRoute = HttpRouter.add(
  "GET",
  "/api/prereqs/:feature",
  httpHandler(
    Effect.gen(function* () {
      const params = yield* HttpRouter.params;
      const feature = params["feature"] ?? "";

      if (!(feature in PREREQ_REGISTRY)) {
        return jsonResponse({ error: `Unknown feature: ${feature}` }, { status: 400 });
      }

      const tools = PREREQ_REGISTRY[feature as PrereqFeature];
      const status = yield* Effect.promise(async () => {
        const entries = await Promise.all(
          tools.map(async (tool) => ({
            tool,
            installed: await isToolInstalled(tool),
            installable: INSTALLABLE_TOOLS.includes(tool as PrereqTool),
          }))
        );
        return entries;
      });

      const missing = status.filter((s) => !s.installed);

      return jsonResponse({
        feature,
        tools: status,
        ready: missing.length === 0,
        missing: missing.map((m) => m.tool),
      });
    })
  )
);

// ─── Route: POST /api/prereqs/install ─────────────────────────────────────────

const installToolRoute = HttpRouter.add(
  "POST",
  "/api/prereqs/install",
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const body = (yield* readJsonBody) as { tool?: string };
      const tool = body.tool;

      if (!tool) {
        return jsonResponse({ error: "Missing 'tool' in request body" }, { status: 400 });
      }

      if (!INSTALLABLE_TOOLS.some((t) => t === tool)) {
        return jsonResponse(
          { error: `Tool '${tool}' is not auto-installable` },
          { status: 400 }
        );
      }

      const result = yield* Effect.promise(() =>
        installTool(tool as PrereqTool)
      );

      return jsonResponse(result, { status: result.success ? 200 : 500 });
    })
  )
);

// ─── Routes: /api/prereqs/installs (PAN-6557) ─────────────────────────────────

let setupInstaller: () => SetupInstaller = sharedSetupInstaller;

/** Test seam: the installer the setup install routes use. */
export function _setSetupInstallerForTests(installer: SetupInstaller | null): void {
  setupInstaller = installer === null ? sharedSetupInstaller : () => installer;
}

const setupInstallsRoute = HttpRouter.add(
  "GET",
  "/api/prereqs/installs",
  httpHandler(Effect.sync(() => jsonResponse(setupInstaller().report())))
);

const startSetupInstallRoute = HttpRouter.add(
  "POST",
  "/api/prereqs/installs/:target",
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      const target = SETUP_INSTALL_TARGETS.find((name) => name === params["target"]);
      if (!target) {
        return jsonResponse({ error: `Unknown install target: ${params["target"] ?? ""}` }, { status: 400 });
      }
      const status = setupInstaller().start(target, "button");
      if (status.block !== null) {
        return jsonResponse({ error: "not_installable", block: status.block }, { status: 409 });
      }
      return jsonResponse(status, { status: 202 });
    })
  )
);

const ollamaSetupRoute = HttpRouter.add(
  "GET",
  "/api/prereqs/ollama",
  httpHandler(Effect.promise(async () => jsonResponse(await readOllamaSetup())))
);

/**
 * The password dialog opens on the screen of this computer, so only a browser on it gets one; the others get `terminal`.
 * A forwarding header says nothing here: the proxy of the HTTPS address sends one from this computer too.
 */
const raiseFileWatchersRoute = HttpRouter.add(
  "POST",
  "/api/prereqs/file-watchers",
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      if (process.platform !== "linux") return jsonResponse({ error: "Only Linux has this limit." }, { status: 409 });
      const local = resolveRequestCredential(request)?.kind === "root-session"
        && isLoopbackPeer(request) && isLoopbackOrigin(request.headers["origin"] ?? "");
      return jsonResponse(yield* Effect.promise(() => raiseWatchLimit({ local })));
    })
  )
);

/** Admin only: deliberately absent from ROUTE_SCOPES, so no agent token can open a terminal. */
const openSetupTerminalRoute = HttpRouter.add(
  "POST",
  "/api/prereqs/terminals/:id",
  httpHandler(
    Effect.gen(function* () {
      const authError = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      const id = SETUP_TERMINALS.find((name) => name === params["id"]);
      if (!id) return jsonResponse({ error: `Unknown setup terminal: ${params["id"] ?? ""}` }, { status: 400 });
      const result = yield* Effect.promise(() => openSetupTerminal(id));
      if ("error" in result) return jsonResponse(result, { status: 409 });
      return jsonResponse({ sessionName: result.sessionName }, { headers: { "Set-Cookie": result.cookie } });
    })
  )
);

export const prereqsRouteLayer = Layer.mergeAll(
  listPrereqsRoute,
  checkFeatureRoute,
  installToolRoute,
  setupInstallsRoute,
  startSetupInstallRoute,
  ollamaSetupRoute,
  raiseFileWatchersRoute,
  openSetupTerminalRoute
);

export default prereqsRouteLayer;
