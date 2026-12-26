import { describe, expect, it, vi } from 'vitest';

import type { NormalizedConfig, RoleModelRef } from '../../../config-yaml.js';
import type { HarnessPolicyDecision } from '../../../harness-policy.js';
import { resolveWorkerModel } from '../model.js';

const allow = async (): Promise<HarnessPolicyDecision> => ({ allowed: true });

function config(model: RoleModelRef, extra: Partial<Pick<NormalizedConfig, 'providerHarnesses' | 'workhorses'>> = {}) {
  return {
    roles: { worker: { model } },
    ...extra,
  };
}

describe('resolveWorkerModel', () => {
  it('refuses an explicit Gemini model on another harness with the policy reason (PAN-7431)', async () => {
    await expect(resolveWorkerModel({ issueId: 'pan-1', harness: 'pi', model: 'gemini-4-neon' })).rejects.toThrow(
      /^--harness pi cannot run --model gemini-4-neon: .*Gemini models run only through Antigravity\. Select the Antigravity harness\.$/,
    );
    await expect(resolveWorkerModel({ issueId: 'pan-1', harness: 'antigravity', model: 'gemini-4-neon' })).resolves.toBe('gemini-4-neon');
  });

  it('refuses a scalar Anthropic configured pick for codex with the exact FR-3 text', async () => {
    await expect(
      resolveWorkerModel(
        { issueId: 'pan-1', harness: 'codex' },
        { config: config('claude-opus-5-5'), policy: allow },
      ),
    ).rejects.toThrow(
      "--harness codex needs --model: roles.worker.model claude-opus-5-5 is an Anthropic model that Codex cannot run.",
    );
  });

  it('refuses a workhorse:mid reference that resolves to the same Anthropic model', async () => {
    await expect(
      resolveWorkerModel(
        { issueId: 'pan-1', harness: 'codex' },
        {
          config: { roles: { worker: { model: 'workhorse:mid' } }, workhorses: { mid: 'claude-opus-5-5' } },
          policy: allow,
        },
      ),
    ).rejects.toThrow(
      "--harness codex needs --model: roles.worker.model claude-opus-5-5 is an Anthropic model that Codex cannot run.",
    );
  });

  it('returns the OpenAI entry of a 70/30 list for ten different issue ids', async () => {
    const roleModel = [
      { model: 'claude-opus-5-5', weight: 70 },
      { model: 'gpt-6-sol', weight: 30 },
    ];
    for (let i = 0; i < 10; i++) {
      const result = await resolveWorkerModel(
        { issueId: `pan-${i}`, harness: 'codex' },
        { config: config(roleModel), policy: allow },
      );
      expect(result).toBe('gpt-6-sol');
    }
  });

  it('returns a configured OpenAI model unchanged', async () => {
    const result = await resolveWorkerModel(
      { issueId: 'pan-1', harness: 'codex' },
      { config: config('gpt-6-sol'), policy: allow },
    );
    expect(result).toBe('gpt-6-sol');
  });

  it('refuses an Anthropic model for codex even when providerHarnesses routes anthropic to codex', async () => {
    await expect(
      resolveWorkerModel(
        { issueId: 'pan-1', harness: 'codex' },
        {
          config: config('claude-opus-5-5', { providerHarnesses: { anthropic: 'codex' } }),
          policy: allow,
        },
      ),
    ).rejects.toThrow(/cannot run\.$/);
  });

  it('includes the policy denial reason when no other entry fits', async () => {
    const policy = async (): Promise<HarnessPolicyDecision> => ({
      allowed: false,
      reason: 'gpt-6-sol needs Codex CLI 9.9.9 or newer',
    });
    await expect(
      resolveWorkerModel({ issueId: 'pan-1', harness: 'codex' }, { config: config('gpt-6-sol'), policy }),
    ).rejects.toThrow(/gpt-6-sol needs Codex CLI 9.9.9 or newer/);
  });

  it('refuses an explicit Anthropic model naming both flags', async () => {
    const policy = vi.fn(allow);
    await expect(
      resolveWorkerModel(
        { issueId: 'pan-1', harness: 'codex', model: 'claude-opus-5-5' },
        { config: config('gpt-6-sol'), policy },
      ),
    ).rejects.toThrow(
      "--harness codex cannot run --model claude-opus-5-5: claude-opus-5-5 is an Anthropic model that Codex cannot run.",
    );
    expect(policy).not.toHaveBeenCalled();
  });

  it('returns an explicit OpenAI model that the policy allows', async () => {
    const policy = vi.fn(allow);
    const result = await resolveWorkerModel(
      { issueId: 'pan-1', harness: 'codex', model: 'gpt-6-sol' },
      { config: config('claude-opus-5-5'), policy },
    );
    expect(result).toBe('gpt-6-sol');
    expect(policy).toHaveBeenCalledWith('codex', 'gpt-6-sol'); // PAN-7431: an explicit model is checked too
  });
});
