import { readFileSync } from 'node:fs';

/**
 * PAN-8413: the core version that the plugins under integrations/ pin. It is a published one, so it
 * is older than the root package.json version between a release commit and the step that moves it.
 */
export const CORE_PIN = (
  JSON.parse(
    readFileSync(new URL('../../../integrations/claude-code/.claude-plugin/plugin.json', import.meta.url), 'utf-8'),
  ) as { version: string }
).version;
