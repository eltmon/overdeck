import { describe, expect, it } from 'vitest';
import { resolveKimiNativeEffort } from '../kimi-effort.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { getClaudeCodeContextPolicyForModel } from '../agents/provider-env.js';
import { resolveEffort } from '../agents/resolve-effort.js';

describe('managed Kimi effort', () => {
  it.each([
    ['k3', 262144], ['k3[1m]', 1048576], ['k3.2-flash', 1048576],
    // A retired id gets the window of the model it runs as.
    ['kimi-k2.7-code', 1048576],
    ['glm-5.2', 1000000],
  ] as const)('pins both Claude context settings for %s', (model, contextWindow) => {
    expect(getClaudeCodeContextPolicyForModel(model)).toEqual({
      autoCompactWindow: contextWindow,
      maxContextTokens: contextWindow,
    });
  });
  it.each(['k3', 'k3-256k', 'k3[1m]', 'kimi-code/k3', 'kimi-code/k3-256k', 'k3.1-pro', 'k3.1-pro-highspeed', 'k3.2-flash', 'kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed', 'kimi-code/kimi-for-coding'])(
    'requires a resolved effort for %s', (model) => {
      expect(() => resolveKimiNativeEffort(model, undefined)).toThrow('requires a resolved effort level');
    },
  );

  it.each([['low', 'low'], ['medium', 'high'], ['high', 'high'], ['xhigh', 'max'], ['max', 'max']])(
    'preserves the meaning of saved %s effort', (requested, expected) => {
      expect(resolveKimiNativeEffort('k3', requested)).toBe(expected);
    },
  );

  it('rejects an unknown K3 effort rather than silently using the CLI default', () => {
    expect(() => resolveKimiNativeEffort('k3', 'invalid')).toThrow('Invalid Kimi K3/K3.1/K2.8 effort');
  });

  it('translates K3.1 effort the same way as K3', () => {
    expect(resolveKimiNativeEffort('kimi-code/k3.1-pro', 'medium')).toBe('high');
    expect(resolveKimiNativeEffort('k3.1-pro-highspeed', 'xhigh')).toBe('max');
  });

  it('translates K2.8 Preview (kimi-code/kimi-for-coding) effort the same way as K3', () => {
    expect(resolveKimiNativeEffort('kimi-code/kimi-for-coding', 'medium')).toBe('high');
  });

  it.each(['kimi-k2.7-code', 'kimi-for-coding', 'kimi-code/kimi-for-coding-highspeed'])(
    'exposes no adjustable effort for %s', (model) => {
      expect(resolveKimiNativeEffort(model, 'high')).toBeUndefined();
    },
  );

  it.each(['low', 'high', 'max'])(
    'exports explicit %s effort for fresh and resumed native launches', (effort) => {
      for (const resumeSessionId of [undefined, 'existing-session']) {
        const script = generateLauncherScript({
          role: 'work', workingDir: '/workspace', harness: 'kimi-code',
          kimiCodeModel: 'kimi-code/k3', kimiCodeEffort: effort, resumeSessionId,
        });
        expect(script).toContain(`export KIMI_MODEL_THINKING_EFFORT='${effort}'`);
        expect(script.indexOf('export KIMI_MODEL_THINKING_EFFORT')).toBeLessThan(script.indexOf("kimi -m 'kimi-code/k3'"));
        expect(script).not.toContain('--effort');
      }
    },
  );

  it('clears an inherited forced effort for K2.7 instead of claiming it supports levels', () => {
    const script = generateLauncherScript({
      role: 'work', workingDir: '/workspace', harness: 'kimi-code',
      kimiCodeModel: 'kimi-code/kimi-for-coding-highspeed', kimiCodeEffort: 'high',
    });
    expect(script).toContain('unset KIMI_MODEL_THINKING_EFFORT');
    expect(script).not.toContain('export KIMI_MODEL_THINKING_EFFORT');
  });

  it('exports explicit effort for a K2.8 Preview native launch', () => {
    const script = generateLauncherScript({
      role: 'work', workingDir: '/workspace', harness: 'kimi-code',
      kimiCodeModel: 'kimi-code/kimi-for-coding', kimiCodeEffort: 'high',
    });
    expect(script).toContain("export KIMI_MODEL_THINKING_EFFORT='high'");
  });

  it.each([['low', 'low'], ['medium', 'high'], ['high', 'high'], ['xhigh', 'max'], ['max', 'max']] as const)(
    'kimi-code launch translates canonical %s to native %s end to end (F4)', (level, native) => {
      const kimiCodeEffort = resolveEffort({ explicit: level, model: 'kimi-code/k3', harness: 'kimi-code' }).effort;
      const script = generateLauncherScript({
        role: 'work', workingDir: '/workspace', harness: 'kimi-code',
        kimiCodeModel: 'kimi-code/k3', kimiCodeEffort,
      });
      expect(script).toContain(`export KIMI_MODEL_THINKING_EFFORT='${native}'`);
    },
  );

  it.each([['low', 'low'], ['medium', 'high'], ['high', 'high'], ['xhigh', 'max'], ['max', 'max']] as const)(
    'ACP Kimi launch translates canonical %s to native %s end to end (F4)', (level, native) => {
      const acpEffort = resolveEffort({ explicit: level, model: 'k3', harness: 'acp' }).effort;
      const script = generateLauncherScript({
        role: 'work', workingDir: '/workspace', harness: 'acp',
        acpAgentId: 'agent-test', acpProvider: 'kimi', acpWorkspace: '/workspace',
        acpBinaryPath: '/bin/kimi', model: 'k3', acpEffort,
      });
      expect(script).toContain(`--effort '${native}'`);
    },
  );

  it('passes explicit effort into the persistent ACP host', () => {
    const script = generateLauncherScript({
      role: 'work', workingDir: '/workspace', harness: 'acp',
      acpAgentId: 'agent-test', acpProvider: 'kimi', acpWorkspace: '/workspace',
      acpBinaryPath: '/bin/kimi', model: 'kimi-code/k3', acpEffort: 'low',
    });
    expect(script).toContain("--effort 'low'");
  });
});
