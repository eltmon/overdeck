/**
 * PAN-6230 FR-2 (W18): the projects.yaml half of a key rename keeps comments
 * and entry order, records former_keys, pins a derived issue prefix, and can
 * restore the previous text. A temp home only; nothing touches ~/.overdeck.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registryRewrite, renameRegistryKey } from '../../../../src/lib/projects/rename-key/registry.js';
import type { RenameKeyContext } from '../../../../src/lib/projects/rename-key/types.js';

const OLD = 'old-key';
const NEW = 'new-key';
let home: string;

const REGISTRY = `# Overdeck project registry
projects:
  first:
    name: First
    path: /p/first
  ${OLD}:
    name: overdeck # the display name stays
    path: /p/overdeck
  last:
    name: Last
    path: /p/last
    issue_prefix: LST
`;

function ctx(over: Partial<RenameKeyContext> = {}): RenameKeyContext {
  return { oldKey: OLD, newKey: NEW, overdeckHome: home, resume: false, ...over };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-registry-'));
  writeFileSync(join(home, 'projects.yaml'), REGISTRY, 'utf-8');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('registry rewrite (PAN-6230 W18)', () => {
  it('keeps comments and the entry position, and records former_keys', async () => {
    await registryRewrite(ctx()).write();
    const text = readFileSync(join(home, 'projects.yaml'), 'utf-8');
    expect(text).toContain('# Overdeck project registry');
    expect(text).toContain('# the display name stays');
    const keys = [...text.matchAll(/^ {2}([a-z-]+):$/gm)].map((match) => match[1]);
    expect(keys).toEqual(['first', NEW, 'last']);
    expect(text).toMatch(/former_keys: \[ old-key \]/);
  });

  it('pins issue_prefix from the old key when the project had none, and leaves an explicit prefix alone', async () => {
    await registryRewrite(ctx()).write();
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toContain('issue_prefix: OLDKEY');
    await registryRewrite(ctx({ oldKey: 'last', newKey: 'final' })).write();
    const text = readFileSync(join(home, 'projects.yaml'), 'utf-8');
    expect(text).toContain('issue_prefix: LST');
    expect(text).not.toContain('issue_prefix: LAST');
  });

  it('restore() writes the previous text back', async () => {
    const rewrite = registryRewrite(ctx());
    await rewrite.write();
    await rewrite.restore();
    expect(readFileSync(join(home, 'projects.yaml'), 'utf-8')).toBe(REGISTRY);
  });
});

describe('renameRegistryKey', () => {
  it('returns null once the rename is in the text, and refuses an existing new key', () => {
    const renamed = renameRegistryKey(REGISTRY, OLD, NEW)!;
    expect(renameRegistryKey(renamed, OLD, NEW)).toBeNull();
    expect(() => renameRegistryKey(REGISTRY, OLD, 'first')).toThrow('already registered');
  });
});
