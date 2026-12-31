#!/usr/bin/env node
import { readFile } from "node:fs/promises";

/**
 * Verify that the installed Effect package exports the APIs we depend on.
 * Fails fast if a new version removed or renamed something we use.
 *
 * Run after `bun install` and before `npm run build`.
 */

const effectRequired = [
  // Core runtime
  "Effect",
  "Layer",
  "Context",
  "Schema",
  "Stream",
  "Option",
  "Ref",
  "SubscriptionRef",
  "Queue",
  "PubSub",
  // Time / scheduling
  "Schedule",
  "Duration",
  // Error handling
  "Data",
  "Cause",
  // Services
  "ManagedRuntime",
  "Fiber",
];

// Note: @effect/platform-node uses wildcard exports ("./*"), so individual
// module availability is checked at build time by TypeScript. We focus on
// the effect package, where names have changed between versions.

const effect = await import("effect");
const missingEffect = effectRequired.filter((name) => !(name in effect));

if (missingEffect.length > 0) {
  console.error(`Missing effect exports: ${missingEffect.join(", ")}`);
  process.exit(1);
}

// Also verify Context.Service exists (the API we migrated to)
if (typeof effect.Context?.Service !== "function") {
  console.error("Context.Service is missing or not a function");
  process.exit(1);
}

// The modules that lost their "unstable" path in 4.2 (PAN-4551).
const requiredModules = {
  "effect/http": ["HttpRouter", "HttpServerRequest", "HttpServerResponse"],
  "effect/rpc": ["RpcClient", "RpcGroup", "RpcSerialization", "RpcServer"],
  "effect/socket/Socket": ["makeWebSocket", "CloseEvent"],
  "effect/process": ["ChildProcess", "ChildProcessSpawner"],
};
for (const [module, names] of Object.entries(requiredModules)) {
  const exported = await import(module).catch(() => ({}));
  const missing = names.filter((name) => !(name in exported));
  if (missing.length > 0) {
    console.error(`Missing exports of ${module}: ${missing.join(", ")}`);
    process.exit(1);
  }
}

const pkg = await import("effect/package.json", { with: { type: "json" } });
console.log(`OK: effect@${pkg.default.version} exports all required APIs`);
