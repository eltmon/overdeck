/**
 * PAN-5746: the per-file mask restore on its own. A mask restores only to a secret config.yaml
 * holds (in `api_keys`, `models.providers.<p>.api_key` or `tracker_keys`), never to a key the
 * resolved config took from the environment. Checked without the later environment-only filter.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maskSecret, restoreMaskedSecrets } from '@overdeck/contracts';

import { fileHeldSecrets } from '../../../src/lib/config-yaml/secret-references.js';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5746-held-'));
  path = join(dir, 'config.yaml');
  writeFileSync(path, [
    'api_keys:',
    '  openrouter: sk-or-v1-file-0123456789abcdefgh',
    'models:',
    '  providers:',
    '    google:',
    '      api_key: AIza-provider-block-0123456789ab',
    'tracker_keys:',
    '  github: $GITHUB_TOKEN',
  ].join('\n'));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const RESOLVED = {
  apiKeys: {
    openrouter: 'sk-or-v1-file-0123456789abcdefgh',
    google: 'AIza-provider-block-0123456789ab',
    openai: 'sk-proj-from-the-environment-01234',
  },
  trackerKeys: { github: 'ghp_resolved_reference_0123456789ab', linear: 'lin_api_from_the_environment_01' },
};

describe('fileHeldSecrets (PAN-5746)', () => {
  it('keeps keys from api_keys, the provider block and tracker_keys, and drops environment-only keys', () => {
    expect(fileHeldSecrets(RESOLVED, path)).toEqual({
      apiKeys: { openrouter: RESOLVED.apiKeys.openrouter, google: RESOLVED.apiKeys.google },
      trackerKeys: { github: RESOLVED.trackerKeys.github },
    });
  });

  it('a mask restores to a file-held key and to nothing for an environment-only key', () => {
    const settings = {
      api_keys: Object.fromEntries(Object.entries(RESOLVED.apiKeys).map(([key, value]) => [key, maskSecret(value)])),
      tracker_keys: { linear: maskSecret(RESOLVED.trackerKeys.linear) },
    };
    const restored = restoreMaskedSecrets(settings, fileHeldSecrets(RESOLVED, path));
    expect(restored.api_keys).toEqual({ openrouter: RESOLVED.apiKeys.openrouter, google: RESOLVED.apiKeys.google });
    expect(restored.tracker_keys).toEqual({});
  });

  it('an unreadable config.yaml holds nothing', () => {
    expect(fileHeldSecrets(RESOLVED, join(dir, 'missing.yaml'))).toEqual({ apiKeys: {}, trackerKeys: {} });
  });
});
