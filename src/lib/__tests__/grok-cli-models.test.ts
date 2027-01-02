import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { discoverGrokCliModels, forgetGrokCliModels, parseGrokCliModels, queryGrokInitialize, readGrokCliVersion } from '../grok-cli-models.js';
import { resolveAcpProviderSupport } from '../acp/providers.js';

/** The shape Grok Build 1.0.122 answers `initialize` with, plus a model Overdeck does not know. */
const INITIALIZE = {
  _meta: {
    modelState: {
      availableModels: [
        { modelId: 'grok-4.5', name: 'Grok 4.5', _meta: { totalContextTokens: 256000, supportsReasoningEffort: true, reasoningEfforts: [{ value: 'high' }, { value: 'medium' }, { value: 'low' }] } },
        { modelId: 'grok-next', name: 'Grok Next (beta)', _meta: { totalContextTokens: 576000, reasoningEfforts: [{ value: 'max' }, { value: 'low' }, { value: 'minimal' }] } },
        { modelId: 'Not A Model', name: 'x' },
      ],
    },
  },
};

describe('the models the Grok CLI reports (PAN-8565)', () => {
  beforeEach(() => forgetGrokCliModels());

  it('keeps the CLI id and name, its context size and its effort levels', () => {
    expect(parseGrokCliModels(INITIALIZE)).toEqual([
      { id: 'grok-4.5', name: 'Grok 4.5', contextWindow: 256000, effortLevels: ['low', 'medium', 'high'] },
      { id: 'grok-next', name: 'Grok Next (beta)', contextWindow: 576000, effortLevels: ['low', 'max'] },
    ]);
    expect(parseGrokCliModels({})).toEqual([]);
  });

  it('asks the CLI once and answers from the cache', async () => {
    const query = vi.fn(async () => INITIALIZE);
    await discoverGrokCliModels('/bin/grok', query);
    await expect(discoverGrokCliModels('/bin/grok', query)).resolves.toHaveLength(2);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('answers with no model when the CLI fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(discoverGrokCliModels('/bin/grok', async () => { throw new Error('boom'); })).resolves.toEqual([]);
    warn.mockRestore();
  });

  describe('the initialize exchange with a stub CLI', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'grok-stub-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const stub = (body: string) => {
      const path = join(dir, 'grok');
      writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };

    it('returns the result of initialize, without an inherited XAI_API_KEY', async () => {
      vi.stubEnv('XAI_API_KEY', 'xai-test');
      const binary = stub(`process.stdin.once('data', (line) => {
        const request = JSON.parse(line);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { method: request.method, key: process.env.XAI_API_KEY ?? null } }) + '\\n');
      });`);

      await expect(queryGrokInitialize(binary)).resolves.toEqual({ method: 'initialize', key: null });
      vi.unstubAllEnvs();
    });

    it('reads the version line, and null when the CLI cannot say it', async () => {
      await expect(readGrokCliVersion(stub("console.log('grok 2.0.31 (abc) [unified]');"))).resolves.toBe('grok 2.0.31 (abc) [unified]');
      await expect(readGrokCliVersion(join(dir, 'absent'))).resolves.toBeNull();
    });

    it('fails when the CLI exits without an answer', async () => {
      await expect(queryGrokInitialize(stub('process.exit(1);'))).rejects.toThrow(/exited before/);
    });
  });

  it.each([
    ['xhigh', ['low', 'medium', 'high'], 'high'],
    ['xhigh', ['low', 'medium', 'high', 'max'], 'high'],
    ['max', ['low', 'medium', 'high', 'xhigh'], 'xhigh'],
    ['low', ['medium', 'high'], 'medium'],
    ['high', [], 'high'],
  ])('sends effort %s to a model offering %j as %s', (requested, offered, sent) => {
    expect(resolveAcpProviderSupport('grok').resolveEffortValue!(requested, offered)).toBe(sent);
  });
});
