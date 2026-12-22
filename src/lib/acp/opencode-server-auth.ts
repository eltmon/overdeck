/**
 * The password of an OpenCode agent's local control server (PAN-6256).
 *
 * `opencode acp` (1.x) serves an HTTP API on a loopback port and accepts any
 * caller unless `OPENCODE_SERVER_PASSWORD` is set. The ACP host generates one
 * password per launch, hands it to the child by environment and records it for
 * the dashboard at `<OVERDECK_HOME>/agent-tokens/opencode-server/<agentId>`
 * (0600). The isolation policy always read-denies `agent-tokens/` and re-allows
 * only `agent-tokens/<agent|conversation>/<own id>`, so no isolated agent can
 * read this file.
 *
 * The password never goes on a command line, and the host redacts it from
 * everything it writes: OpenCode's tools inherit the variable, so a tool can
 * print it. An agent launched before this change has no file here; its server
 * takes unauthenticated requests until it restarts.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";

import type { ScrubContext } from "../protocol-capture/scrub.js";
import type { AcpSessionRuntimeEvent } from "./session-events.js";

/** OpenCode's default basic-auth user, set explicitly so an inherited value cannot change it. */
export const OPENCODE_SERVER_USERNAME = "opencode";
const OPENCODE_PASSWORD_REDACTED = "<REDACTED>";

const PASSWORD_FORMAT = /^[0-9a-f]{64}$/;

/** How to reach the control server of an agent this process launched. */
export interface OpenCodeServerAccess {
  readonly port: number;
  readonly password: string;
}

export async function reserveOpenCodePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Could not reserve a TCP port for OpenCode");
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

export function openCodeServerPasswordPath(overdeckHome: string, agentId: string): string {
  if (!agentId || agentId === "." || agentId === ".." || /[/\\\0]/.test(agentId)) {
    throw new Error(`Invalid OpenCode agent id: ${JSON.stringify(agentId)}`);
  }
  return join(overdeckHome, "agent-tokens", "opencode-server", agentId);
}

/** Generates this launch's password and records it, replacing the previous launch's. */
export async function createOpenCodeServerPassword(overdeckHome: string, agentId: string): Promise<string> {
  const path = openCodeServerPasswordPath(overdeckHome, agentId);
  const password = randomBytes(32).toString("hex");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${password}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return password;
}

/** The password in a recorded file's text, or null when it is not one Overdeck wrote. */
export function parseOpenCodeServerPassword(raw: string): string | null {
  const password = raw.trim();
  return PASSWORD_FORMAT.test(password) ? password : null;
}

export async function removeOpenCodeServerPassword(overdeckHome: string, agentId: string): Promise<void> {
  await rm(openCodeServerPasswordPath(overdeckHome, agentId), { force: true });
}

export function openCodeServerEnv(password: string): Record<string, string> {
  return { OPENCODE_SERVER_USERNAME, OPENCODE_SERVER_PASSWORD: password };
}

export function openCodeServerAuthHeaders(password: string): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`${OPENCODE_SERVER_USERNAME}:${password}`).toString("base64")}` };
}

/** One authenticated request to the agent's control server. */
export function fetchOpenCodeServer(
  server: OpenCodeServerAccess,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  return fetchImpl(`http://127.0.0.1:${server.port}${path}`, {
    ...init,
    headers: { ...init.headers, ...openCodeServerAuthHeaders(server.password) },
  });
}

/** A function that replaces the password in text; the identity when there is none. */
export function openCodePasswordRedactor(password: string | undefined): (text: string) => string {
  return password ? (text) => text.replaceAll(password, OPENCODE_PASSWORD_REDACTED) : (text) => text;
}

/**
 * Redacts the password from streamed assistant and thought text, where it can arrive split
 * over several deltas and each delta is written on its own. Text that could be the start of
 * the password is held until the next event shows whether it is; any other event releases it.
 */
export function openCodeEventRedactor(
  password: string | undefined,
): (event: AcpSessionRuntimeEvent) => AcpSessionRuntimeEvent[] {
  if (!password) return (event) => [event];
  const redact = openCodePasswordRedactor(password);
  let held: Extract<AcpSessionRuntimeEvent, { _tag: "ContentDelta" | "ThoughtDelta" }> | undefined;
  return (event) => {
    const released: AcpSessionRuntimeEvent[] = [];
    if (held && held._tag !== event._tag) {
      released.push(held);
      held = undefined;
    }
    if (event._tag !== "ContentDelta" && event._tag !== "ThoughtDelta") return [...released, event];
    const text = redact((held?.text ?? "") + event.text);
    held = undefined;
    let size = Math.min(password.length - 1, text.length);
    while (size > 0 && !text.endsWith(password.slice(0, size))) size -= 1;
    if (size > 0) held = { ...event, text: text.slice(-size) };
    const safe = text.slice(0, text.length - size);
    return safe ? [...released, { ...event, text: safe }] : released;
  };
}

/** The protocol-capture scrub context with the password added to what it replaces. */
export function withOpenCodePasswordScrub(context: ScrubContext, password: string | undefined): ScrubContext {
  return password ? { paths: [...context.paths, { value: password, placeholder: OPENCODE_PASSWORD_REDACTED }] } : context;
}

/**
 * Wraps an `opencode attach` argv so the client gets the password from its file.
 * Terminal hosts pass pane environment as arguments (`tmux new-session -e K=V`),
 * so only the file's path may appear in the argv or the pane environment.
 */
export function withOpenCodePasswordFile(passwordFile: string, argv: readonly string[]): string[] {
  const script = [
    'IFS= read -r OPENCODE_SERVER_PASSWORD < "$1" || exit 1',
    `OPENCODE_SERVER_USERNAME=${OPENCODE_SERVER_USERNAME}`,
    "export OPENCODE_SERVER_PASSWORD OPENCODE_SERVER_USERNAME",
    "shift",
    'exec "$@"',
  ].join("; ");
  return ["/bin/sh", "-c", script, "opencode-attach", passwordFile, ...argv];
}
