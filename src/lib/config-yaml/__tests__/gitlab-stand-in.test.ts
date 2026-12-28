/** PAN-7850: the stand-in token that keeps `glab` away from the user's keyring is no GitLab key of the config. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { clearConfigCache, loadConfigSync } from '../../config-yaml.js';
import { NO_SIGN_IN } from '../../user-access.js';

beforeEach(clearConfigCache);
afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigCache();
});

it.each([[NO_SIGN_IN, undefined], ['a-real-one', 'a-real-one']])('GITLAB_TOKEN=%s gives the key %s', (token, key) => {
  vi.stubEnv('GITLAB_TOKEN', token);
  expect(loadConfigSync().config.trackerKeys.gitlab).toBe(key);
});
