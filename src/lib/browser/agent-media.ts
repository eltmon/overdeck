/**
 * The agent media features of each tab (PAN-6043 PRD D-7): `prefers-reduced-motion`,
 * `forced-colors`, `prefers-contrast` and the media type. A leaf module (contracts types only):
 * `agent-environment.ts` writes it and `site-display.ts` `applyAppearance` reads it, so the
 * agent's features ride on the one `Emulation.setEmulatedMedia` call that also carries the
 * operator's `prefers-color-scheme` (each call replaces every feature).
 */
import type { BrowserAgentMedia } from '@overdeck/contracts';

const media = new WeakMap<object, BrowserAgentMedia>();

/** The tab's agent media, or null when the agent set none. */
export const agentMediaFor = (tab: object): BrowserAgentMedia | null => media.get(tab) ?? null;

/**
 * Merges `change` into the tab's agent media: an undefined field keeps its value, null clears it.
 * `null` clears everything.
 */
export function storeAgentMedia(tab: object, change: BrowserAgentMedia | null): void {
  const merged: Record<string, string> = {};
  if (change !== null) {
    for (const [key, value] of Object.entries({ ...media.get(tab), ...change })) {
      if (typeof value === 'string') merged[key] = value;
    }
  }
  if (Object.keys(merged).length === 0) media.delete(tab);
  else media.set(tab, merged as BrowserAgentMedia);
}

/** The CDP media features for the agent media (none when unset). */
export function agentMediaFeatures(agent: BrowserAgentMedia | null): Array<{ readonly name: string; readonly value: string }> {
  if (!agent) return [];
  return [
    ...(agent.reducedMotion ? [{ name: 'prefers-reduced-motion', value: agent.reducedMotion }] : []),
    ...(agent.forcedColors ? [{ name: 'forced-colors', value: agent.forcedColors }] : []),
    ...(agent.contrast ? [{ name: 'prefers-contrast', value: agent.contrast }] : []),
  ];
}
