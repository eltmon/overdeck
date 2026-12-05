import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { loadConfigSync } from '../config-yaml.js';

/** The browser host's settings from ~/.overdeck/config.yaml, with defaults when the block is absent (PAN-6037). */
export function readBrowserConfig(): NormalizedBrowserConfig {
  return loadConfigSync().config.browser ?? DEFAULT_NORMALIZED_BROWSER;
}
