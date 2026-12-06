/**
 * PAN-5754: an isolated agent's package caches live under its own `agent-caches/<kind>/<id>`
 * directory. The shared caches under the home directory hold code that runs outside the sandbox
 * (package managers, browsers, tool environments), so they stay read-only to the agent; these
 * variables point every common package manager at the private directory instead.
 * The directory is removed when the owner's tokens are revoked for its issue at close-out
 * (agents) or when the conversation stops (lane conversations).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

export function agentCacheEnv(cacheDir: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): Record<string, string> {
  const at = (name: string) => join(cacheDir, name);
  return {
    XDG_CACHE_HOME: at('xdg'),
    BUN_INSTALL_CACHE_DIR: at('bun'),
    npm_config_cache: at('npm'),
    npm_config_store_dir: at('pnpm-store'),
    YARN_CACHE_FOLDER: at('yarn'),
    GRADLE_USER_HOME: at('gradle'),
    CARGO_HOME: at('cargo'),
    GOPATH: at('go'),
    GOCACHE: at('go-build'),
    UV_CACHE_DIR: at('uv'),
    PUPPETEER_CACHE_DIR: at('puppeteer'),
    COREPACK_HOME: at('corepack'),
    // Installed browsers stay where they are (read-only); XDG_CACHE_HOME would otherwise hide them.
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ?? join(home, '.cache', 'ms-playwright'),
  };
}
