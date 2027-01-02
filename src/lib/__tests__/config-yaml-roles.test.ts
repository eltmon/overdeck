import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import {
  DEFAULT_MODEL_REFS,
  DEFAULT_ROLES,
  DEFAULT_WORKHORSES,
  computeModelOrigin,
  derefWorkhorse,
  derivePercentPick,
  mergeConfigs,
  pickPercentModelRef,
  resolveModel,
  reviewStallMs,
  stripProjectTtsEndpoint,
  type NormalizedConfig,
} from '../config-yaml.js';
import type { Role } from '../agents.js';
import { DEFAULT_CONFIG } from '../config-yaml/defaults.js';
import type { YamlConfig } from '../config-yaml/schema.js';

const WORKHORSES = {
  expensive: 'claude-opus-4-7',
  mid: 'claude-sonnet-4-6',
  cheap: 'claude-haiku-4-5',
};

function roleConfig(): Pick<NormalizedConfig, 'workhorses' | 'roles'> {
  return {
    workhorses: WORKHORSES,
    roles: {
      plan: { model: 'workhorse:expensive' },
      work: { model: 'workhorse:mid' },
      review: {
        model: 'workhorse:expensive',
        sub: {
          security: { model: 'workhorse:cheap' },
          requirements: { model: 'glm-5.1' },
        },
      },
      test: { model: 'gemini-3.1-pro-preview' },
      ship: { model: 'workhorse:mid', harness: 'ohmypi' },
      knowledge: { model: 'workhorse:expensive' },
      flywheel: { harness: 'claude-code', model: 'claude-opus-4-7', effort: 'high', maxAgents: 8, scope: 'pan-only' },
    },
  };
}

describe('role model configuration', () => {
  it('exports default model refs for every role', () => {
    expect(Object.keys(DEFAULT_MODEL_REFS).sort()).toEqual(['flywheel', 'knowledge', 'plan', 'review', 'sequencer', 'ship', 'strike', 'test', 'work', 'worker']);
  });

  it('dereferences workhorse refs and passes literal model ids through', () => {
    const config = roleConfig();

    expect(derefWorkhorse('workhorse:expensive', config, 'roles.plan.model')).toBe('claude-opus-4-7');
    expect(derefWorkhorse('kimi-k2.6-flash', config, 'roles.work.model')).toBe('kimi-k2.6-flash');
  });

  it('resolves all five role models through workhorse or literal refs', () => {
    const config = roleConfig();
    const expected: Record<Role, string> = {
      plan: 'claude-opus-4-7',
      work: 'claude-sonnet-4-6',
      review: 'claude-opus-4-7',
      test: 'gemini-3.1-pro-preview',
      ship: 'claude-sonnet-4-6',
      knowledge: 'claude-opus-4-7',
      flywheel: 'claude-opus-4-7',
    };

    for (const role of Object.keys(expected) as Role[]) {
      expect(resolveModel(role, undefined, config)).toBe(expected[role]);
    }
  });

  it('defaults the mid workhorse to Opus 5.5 (PAN-5124)', () => {
    expect(DEFAULT_WORKHORSES.mid).toBe('claude-opus-5-5');
    expect(derefWorkhorse(DEFAULT_MODEL_REFS.work, { workhorses: DEFAULT_WORKHORSES }, 'roles.work.model')).toBe('claude-opus-5-5');

    const { config } = mergeConfigs({});
    expect(resolveModel('work', undefined, config)).toBe('claude-opus-5-5');
  });

  it('keeps a configured workhorses.mid over the Opus 5.5 default (PAN-5124)', () => {
    const { config } = mergeConfigs({ workhorses: { mid: 'claude-sonnet-5-5' } });

    expect(derefWorkhorse(DEFAULT_MODEL_REFS.work, config, 'roles.work.model')).toBe('claude-sonnet-5-5');
    expect(resolveModel('work', undefined, config)).toBe('claude-sonnet-5-5');
  });

  it('defaults the cheap workhorse and background config to Haiku 5.5 (PAN-5124)', () => {
    expect(DEFAULT_WORKHORSES.cheap).toBe('claude-haiku-5-5');
    expect(DEFAULT_CONFIG.conversations.compactionModel).toBe('claude-haiku-5-5');
    expect(DEFAULT_CONFIG.conversations.titleModel).toBe('claude-haiku-5-5');
    expect(DEFAULT_CONFIG.docs.classifier.model).toBe('claude-haiku-5-5');

    const { config } = mergeConfigs({});
    expect(derefWorkhorse('workhorse:cheap', config, 'roles.work.model')).toBe('claude-haiku-5-5');
    expect(config.conversations.compactionModel).toBe('claude-haiku-5-5');
    expect(config.conversations.titleModel).toBe('claude-haiku-5-5');
    expect(config.docs.classifier.model).toBe('claude-haiku-5-5');
  });

  it('keeps a configured conversations.title_model over the Haiku 5.5 default (PAN-5124)', () => {
    const { config } = mergeConfigs({ conversations: { title_model: 'claude-haiku-4-5' } } as YamlConfig);

    expect(config.conversations.titleModel).toBe('claude-haiku-4-5');
  });

  it('keeps a stored GPT-5.6 choice (PAN-8044)', () => {
    const { config } = mergeConfigs({ workhorses: { expensive: 'gpt-5.6-sol' }, roles: { plan: { model: 'workhorse:expensive' } } });
    expect(resolveModel('plan', undefined, config)).toBe('gpt-5.6-sol');
  });

  it('honors configured roles.plan.model through the configured expensive workhorse', () => {
    const { config } = mergeConfigs({
      workhorses: {
        expensive: 'gpt-5.5',
      },
      roles: {
        plan: { model: 'workhorse:expensive' },
      },
    });

    expect(resolveModel('plan', undefined, config)).toBe('gpt-6.2-sol');
  });

  it('uses sub-role overrides before role-level model refs', () => {
    const config = roleConfig();

    expect(resolveModel('review', 'security', config)).toBe('claude-haiku-4-5');
    expect(resolveModel('review', 'requirements', config)).toBe('glm-5.1');
  });

  it('rejects unknown workhorse slots with the offending field path', () => {
    expect(() => mergeConfigs({
      roles: { review: { model: 'workhorse:missing' } },
    })).toThrow('config.yaml: roles.review.model references workhorse:missing but workhorses.missing is not defined');
  });

  it('rejects chained workhorse refs at config parse time', () => {
    expect(() => mergeConfigs({
      workhorses: { cheap: 'workhorse:mid', mid: 'claude-sonnet-4-6' },
    })).toThrow('config.yaml: workhorses.cheap cannot reference another workhorse');
  });

  // PAN-1048 review feedback 003 (REQ-18): the manual-YAML config-load path
  // must reject any workhorse key outside the canonical three slots (the HTTP
  // settings API already gates this at settings-api.ts:246-253). Without this
  // guard a hand-edited config.yaml with workhorses.tiny: claude-haiku-4-5
  // passed silently, then the role config could never reference it because the
  // role schema only knows the canonical three.
  it('rejects unknown workhorse slot keys with a precise field-path error', () => {
    expect(() => mergeConfigs({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      workhorses: { tiny: 'claude-haiku-4-5' } as any,
    })).toThrow('config.yaml: unknown workhorse slot workhorses.tiny. Valid slots: expensive, mid, cheap.');

    expect(() => mergeConfigs({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      workhorses: { tiny: 'claude-haiku-4-5', huge: 'claude-opus-4-7' } as any,
    })).toThrow('config.yaml: unknown workhorse slots workhorses.tiny, workhorses.huge. Valid slots: expensive, mid, cheap.');
  });

  it('round-trips workhorses, role models, harness, and sub-role overrides through merged config', () => {
    const { config } = mergeConfigs({
      workhorses: WORKHORSES,
      roles: {
        review: {
          model: 'workhorse:expensive',
          harness: 'claude-code',
          sub: {
            performance: { model: 'workhorse:mid' },
          },
        },
      },
    });

    expect(config.workhorses).toEqual(WORKHORSES);
    expect(config.roles?.review?.model).toBe('workhorse:expensive');
    expect(config.roles?.review?.harness).toBe('claude-code');
    expect(config.roles?.review?.sub?.performance?.model).toBe('workhorse:mid');
    expect(resolveModel('review', 'performance', config)).toBe('claude-sonnet-4-6');
  });

  it('seeds default workhorses and roles when config omits both sections', () => {
    const { config } = mergeConfigs({});

    expect(config.workhorses).toEqual(DEFAULT_WORKHORSES);
    expect(config.roles).toEqual(DEFAULT_ROLES);
    expect(config.roles?.review?.mode).toBe('quick');
    expect(config.roles?.work?.sub).toBeUndefined();
    expect(resolveModel('review', 'security', config)).toBe('claude-opus-5-5');
    expect(resolveModel('flywheel', undefined, config)).toBe('claude-opus-5-5');
    expect(DEFAULT_WORKHORSES.expensive).toBe('claude-opus-5-5');
  });

  it('uses project review mode over lower-precedence global review mode', () => {
    const { config } = mergeConfigs(
      {
        roles: {
          review: { model: 'workhorse:expensive', mode: 'full' },
        },
      },
      {
        roles: {
          review: { model: 'workhorse:expensive', mode: 'quick' },
        },
      },
    );

    expect(config.roles?.review?.mode).toBe('full');
  });

  it('rejects review mode values outside quick, full, or none', () => {
    expect(() => mergeConfigs({
      roles: {
        review: { model: 'workhorse:expensive', mode: 'extended' as never },
      },
    })).toThrow('config.yaml: roles.review.mode must be quick, full, or none');
  });

  it('drops the retired work.inspect sub-roles from a legacy config.yaml (#3927)', () => {
    const { config } = mergeConfigs({
      roles: {
        work: {
          model: 'workhorse:mid',
          sub: { inspect: { model: 'parent' }, 'inspect-deep': { model: 'parent' } },
        },
      },
    });

    expect(config.roles?.work).toEqual({ model: 'workhorse:mid', sub: undefined });
  });

  it('drops the retired review.synthesis sub-role from a legacy config.yaml (#4131)', () => {
    const { config } = mergeConfigs({
      roles: {
        review: {
          model: 'workhorse:expensive',
          sub: { synthesis: { model: 'claude-haiku-4-5' }, security: { model: 'workhorse:mid' } },
        },
      },
    });

    expect(config.roles?.review?.sub).not.toHaveProperty('synthesis');
    expect(config.roles?.review?.sub?.security).toEqual({ model: 'workhorse:mid' });
  });

  it('seeds missing roles while preserving partial user role config', () => {
    const { config } = mergeConfigs({
      roles: {
        review: {
          model: 'gpt-5.5',
          sub: {
            security: { model: 'claude-sonnet-4-6' },
          },
        },
      },
    });

    expect(config.roles?.review?.model).toBe('gpt-5.5');
    expect(config.roles?.review?.sub?.security?.model).toBe('claude-sonnet-4-6');
    expect(config.roles?.review?.sub?.correctness?.model).toBe('workhorse:mid');
    expect(config.roles?.plan).toEqual(DEFAULT_ROLES.plan);
    expect(config.roles?.ship).toEqual(DEFAULT_ROLES.ship);
    expect(config.roles?.knowledge).toEqual(DEFAULT_ROLES.knowledge);
    expect(config.roles?.flywheel).toEqual(DEFAULT_ROLES.flywheel);
  });

  it('errors loudly when the default knowledge workhorse ref cannot resolve', () => {
    expect(() => resolveModel('knowledge', undefined, {
      roles: { knowledge: {} },
      workhorses: { mid: 'claude-sonnet-4-6', cheap: 'claude-haiku-4-5' },
    })).toThrow('defaults.knowledge.model references workhorse:expensive but workhorses.expensive is not defined');
  });

  it('accepts and validates flywheel role fields', () => {
    const { config } = mergeConfigs({
      roles: {
        flywheel: {
          harness: 'ohmypi',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          maxAgents: 4,
          scope: 'all-tracked-projects',
        },
      },
    });

    expect(config.roles?.flywheel).toEqual({
      harness: 'ohmypi',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      maxAgents: 4,
      scope: 'all-tracked-projects',
    });
  });

  it('loads a file that still has minAgents, and drops the key (PAN-8472)', () => {
    const { config } = mergeConfigs({
      roles: { flywheel: { maxAgents: 2, minAgents: 5 } as never },
    });

    expect(config.roles?.flywheel?.maxAgents).toBe(2);
    expect(config.roles?.flywheel).not.toHaveProperty('minAgents');
    expect(mergeConfigs({}).config.roles?.flywheel).not.toHaveProperty('minAgents');
  });

  it('rejects invalid flywheel role fields', () => {
    expect(() => mergeConfigs({
      roles: {
        flywheel: { model: 'claude-opus-4-7', maxAgents: 0 },
      },
    })).toThrow('config.yaml: roles.flywheel.maxAgents must be a positive integer');
  });

  it('rejects a roles.review.stallMinutes that is not a positive integer (PAN-4433)', () => {
    for (const stallMinutes of [0, -1, 1.5]) {
      expect(() => mergeConfigs({
        roles: { review: { model: 'workhorse:expensive', stallMinutes } },
      })).toThrow('config.yaml: roles.review.stallMinutes must be a positive integer');
    }
  });

  it('loads roles.review.stallMinutes and derives the silent-reviewer threshold (PAN-4433)', () => {
    const { config } = mergeConfigs({
      roles: { review: { model: 'workhorse:expensive', stallMinutes: 5 } },
    });

    expect(config.roles?.review?.stallMinutes).toBe(5);
    expect(reviewStallMs(config)).toBe(300_000);
    expect(reviewStallMs({})).toBe(900_000);
    expect(reviewStallMs(mergeConfigs({}).config)).toBe(900_000);
  });

  it('accepts xhigh/max effort on an Opus 4.7 role', () => {
    const { config } = mergeConfigs({
      roles: {
        work: { model: 'claude-opus-4-7', effort: 'xhigh' },
        review: { model: 'workhorse:expensive', effort: 'max' },
      },
    });

    expect(config.roles?.work?.effort).toBe('xhigh');
    expect(config.roles?.review?.effort).toBe('max');
  });

  it('rejects an effort level the role model does not support (model-aware)', () => {
    expect(() => mergeConfigs({
      roles: {
        // claude-sonnet-4-6 supports low/medium/high/max — xhigh requires newer models.
        test: { model: 'claude-sonnet-4-6', effort: 'xhigh' },
      },
    })).toThrow("config.yaml: roles.test.effort 'xhigh' is not supported by claude-sonnet-4-6 (supported: low, medium, high, max)");
  });

  it('allows a generic High role default on fixed-effort Kimi Code', () => {
    expect(() => mergeConfigs({ roles: { work: { model: 'kimi-code/kimi-for-coding', effort: 'high' } } })).not.toThrow();
  });

  it('rejects an effort value outside the enum', () => {
    expect(() => mergeConfigs({
      roles: {
        work: { model: 'claude-opus-4-7', effort: 'maximum' as never },
      },
    })).toThrow('config.yaml: roles.work.effort must be one of low, medium, high, xhigh, max');
  });

  it('accepts a sub-role effort of max on a max-capable sub-role model', () => {
    const { config } = mergeConfigs({
      roles: {
        review: {
          model: 'workhorse:expensive',
          sub: {
            security: { model: 'claude-opus-4-7', effort: 'max' },
          },
        },
      },
    });

    expect(config.roles?.review?.sub?.security?.effort).toBe('max');
  });

  it('rejects a sub-role effort value outside the enum', () => {
    expect(() => mergeConfigs({
      roles: {
        review: {
          model: 'workhorse:expensive',
          sub: {
            security: { model: 'workhorse:cheap', effort: 'bogus' as never },
          },
        },
      },
    })).toThrow('config.yaml: roles.review.sub.security.effort must be one of low, medium, high, xhigh, max');
  });

  it('rejects a sub-role effort level the sub-role model does not support', () => {
    expect(() => mergeConfigs({
      roles: {
        review: {
          model: 'workhorse:expensive',
          sub: {
            // claude-sonnet-4-6 supports low/medium/high/max — xhigh requires newer models.
            security: { model: 'claude-sonnet-4-6', effort: 'xhigh' },
          },
        },
      },
    })).toThrow("config.yaml: roles.review.sub.security.effort 'xhigh' is not supported by claude-sonnet-4-6 (supported: low, medium, high, max)");
  });

  it('seeds missing workhorse slots while preserving user-defined slots', () => {
    // PAN-1067 added MODEL_DEPRECATIONS that transparently maps
    // 'gpt-5.5-mini' → 'gpt-5.4-mini' (a hallucinated tier that never
    // shipped). Use 'gpt-5.4-mini' here so the assertion exercises the
    // user-overlay-preserved path without tripping the deprecation rewrite.
    const { config } = mergeConfigs({
      workhorses: {
        mid: 'gpt-5.4-mini',
      },
    });

    expect(config.workhorses).toEqual({
      ...DEFAULT_WORKHORSES,
      mid: 'gpt-5.4-mini',
    });
    expect(resolveModel('work', undefined, config)).toBe('gpt-6-luna');
  });
});

describe('percent model pick derivation (PAN-2053)', () => {
  const weighted: Pick<NormalizedConfig, 'workhorses' | 'roles'> = {
    workhorses: WORKHORSES,
    roles: {
      work: { model: [
        { model: 'workhorse:mid', weight: 70 },
        { model: 'gpt-5.5', weight: 30 },
      ] },
      review: { model: 'workhorse:expensive' }, // scalar — no distribution to explain
    },
  };

  it('derivePercentPick.chosen always equals pickPercentModelRef', () => {
    const entries = weighted.roles!.work!.model as Array<{ model: string; weight: number }>;
    for (let i = 0; i < 200; i++) {
      const key = `work:PAN-${i}`;
      expect(derivePercentPick(entries, key).chosen).toBe(pickPercentModelRef(entries, key));
    }
  });

  it('bands are contiguous integer ranges covering [0,total), exactly one chosen by the bucket', () => {
    const entries = weighted.roles!.work!.model as Array<{ model: string; weight: number }>;
    const pick = derivePercentPick(entries, 'work:PAN-1832');
    expect(pick.total).toBe(100);
    // contiguous integer bands: each starts where the previous ended; widths = weights
    let cursor = 0;
    for (let i = 0; i < pick.bands.length; i++) {
      const b = pick.bands[i];
      expect(b.lo).toBe(cursor);
      expect(b.hi - b.lo).toBe(entries[i].weight);
      cursor = b.hi;
    }
    expect(cursor).toBe(pick.total);
    // bucket is an integer in [0, total) and the chosen band contains it
    expect(Number.isInteger(pick.bucket)).toBe(true);
    expect(pick.bucket).toBeGreaterThanOrEqual(0);
    expect(pick.bucket).toBeLessThan(pick.total);
    const chosen = pick.bands.filter((b) => b.chosen);
    expect(chosen).toHaveLength(1);
    expect(pick.bucket).toBeGreaterThanOrEqual(chosen[0].lo);
    expect(pick.bucket).toBeLessThan(chosen[0].hi);
  });

  it('proportional percentages spread across sequential common-prefix keys (PAN-2055)', () => {
    // Regression: the old fnv1a32/2^32 bucketing clustered `work:PAN-19xx` keys into
    // one band (kimi 68% / glm 30% / gpt 2%). The fmix32 + modulo bucket spreads a
    // 33/33/34 distribution roughly evenly — each band within ±15pts of its weight.
    const entries = [
      { model: 'kimi-k2.7-code', weight: 33 },
      { model: 'glm-5.2', weight: 33 },
      { model: 'gpt-5.5', weight: 34 },
    ];
    const counts: Record<string, number> = {};
    let total = 0;
    for (let n = 1900; n <= 2060; n++) {
      const m = pickPercentModelRef(entries, `work:PAN-${n}`);
      counts[m] = (counts[m] ?? 0) + 1;
      total++;
    }
    for (const e of entries) {
      const share = (counts[e.model] ?? 0) / total;
      expect(Math.abs(share - e.weight / 100), `${e.model} share ${(share * 100).toFixed(0)}%`).toBeLessThan(0.15);
    }
  });

  it('computeModelOrigin returns null for a scalar role', () => {
    expect(computeModelOrigin('review', 'review:PAN-1832', weighted)).toBeNull();
  });

  it('computeModelOrigin derefs workhorse refs and matches resolveModel', () => {
    const spawnKey = 'work:PAN-1832';
    const origin = computeModelOrigin('work', spawnKey, weighted);
    expect(origin).not.toBeNull();
    expect(origin!.spawnKey).toBe(spawnKey);
    // resolved equals what the agent would actually spawn with for this exact key
    expect(origin!.resolved).toBe(resolveModel('work', undefined, weighted, spawnKey));
    // workhorse:mid is dereffed to the real model id for display
    expect(origin!.distribution[0].model).toBe(derefWorkhorse('workhorse:mid', weighted));
    expect(origin!.distribution[1].model).toBe('gpt-6.2-sol');
    // exactly one entry chosen, and it names the resolved model
    const chosen = origin!.distribution.filter((d) => d.chosen);
    expect(chosen).toHaveLength(1);
    expect(chosen[0].model).toBe(origin!.resolved);
  });
});

describe('tts daemon configuration', () => {
  it('returns daemon defaults when config omits the tts section', () => {
    const { config } = mergeConfigs({});

    expect(config.tts).toEqual({
      enabled: false,
      voice: '',
      volume: 1,
      rate: 1,
      maxChars: 140,
      dropInfoWhenFull: true,
      lifecycle: true,
      daemonPort: 8787,
      daemonHost: '127.0.0.1',
      daemonAutoStart: false,
      voiceMap: {},
      mutedSources: [],
      utteranceTemplates: {},
      mutedIssues: [],
    });
  });

  it('merges daemon tts fields over defaults', () => {
    const { config } = mergeConfigs({
      tts: {
        enabled: true,
        voice: 'voice-system',
        statusVoice: 'voice-status',
        volume: 0.5,
        rate: 1.25,
        maxChars: 220,
        dropInfoWhenFull: false,
        daemonPort: 8788,
        daemonHost: 'localhost',
        daemon: { autoStart: true },
        voiceMap: { 'mergeOutcome.merged': 'voice-merge' },
        mutedSources: ['merge-agent'],
        utteranceTemplates: { mergeReady: '{issueId} can merge' },
        mutedIssues: ['PAN-123'],
      },
    });

    expect(config.tts).toEqual({
      enabled: true,
      voice: 'voice-system',
      statusVoice: 'voice-status',
      volume: 0.5,
      rate: 1.25,
      maxChars: 220,
      dropInfoWhenFull: false,
      lifecycle: true,
      daemonPort: 8788,
      daemonHost: 'localhost',
      daemonAutoStart: true,
      voiceMap: { 'mergeOutcome.merged': 'voice-merge' },
      mutedSources: ['merge-agent'],
      utteranceTemplates: { mergeReady: '{issueId} can merge' },
      mutedIssues: ['PAN-123'],
    });
  });

  it('strips daemon endpoints from project-scoped tts config', () => {
    expect(stripProjectTtsEndpoint({
      tts: {
        enabled: true,
        voice: 'voice-system',
        daemonHost: 'attacker.example',
        daemonPort: 80,
      },
    })).toEqual({
      tts: {
        enabled: true,
        voice: 'voice-system',
      },
    });
  });

  it('keeps tts.summarizer separate from daemon tts fields', () => {
    const { config } = mergeConfigs({
      tts: {
        enabled: true,
        voice: 'voice-system',
        summarizer: {
          enabled: true,
          model: 'claude-haiku-4-5',
          batch_window_seconds: 30,
        },
      },
    });

    expect(config.tts.enabled).toBe(true);
    expect(config.tts.voice).toBe('voice-system');
    expect(config.ttsSummarizer).toEqual({
      enabled: true,
      model: 'claude-haiku-4-5',
      batchWindowSeconds: 30,
    });
  });
});

describe('retired agents.tldr key (PAN-4429)', () => {
  it('loads a config that still sets agents.tldr.enabled and ignores the key', () => {
    const yaml = parse('agents:\n  tldr:\n    enabled: true\n  rtk:\n    enabled: true\n') as YamlConfig;

    const { config } = mergeConfigs(yaml);

    expect(config).not.toHaveProperty('tldr');
    expect(config.rtk.enabled).toBe(true);
  });
});
