/**
 * Host-only half of the OpenCode password redaction (PAN-6256). Kept apart from
 * opencode-server-auth.ts, which the dashboard loads, so the dashboard does not
 * pull in the ACP event types.
 */
import { openCodePasswordRedactor } from "./opencode-server-auth.js";
import type { AcpSessionRuntimeEvent } from "./session-events.js";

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
