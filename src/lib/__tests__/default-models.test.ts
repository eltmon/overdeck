/**
 * PAN-8148: the five model defaults the operator chose on 2026-12-30, in one place.
 */
import { describe, expect, it } from 'vitest';

import { getPreset } from '../model-presets/presets.js';
import { PROVIDERS } from '../providers.js';
import { getMiniMaxDefaultsApi } from '../settings-api.js';

describe('the default models (PAN-8148)', () => {
  it('names the five defaults', () => {
    expect({
      zaiBigAndMiddle: [PROVIDERS.zai.tierModels?.opus, PROVIDERS.zai.tierModels?.sonnet],
      alibabaBig: PROVIDERS.dashscope.tierModels?.opus,
      openaiPresetExpensive: getPreset('openai')!.values['workhorses.expensive'],
      minimaxMiddleAndSmall: [PROVIDERS.minimax.tierModels?.sonnet, PROVIDERS.minimax.tierModels?.haiku, PROVIDERS.minimax.haikuModel],
      minimaxBig: PROVIDERS.minimax.tierModels?.opus,
    }).toEqual({
      zaiBigAndMiddle: ['glm-5.4', 'glm-5.4'],
      alibabaBig: 'qwen4-max',
      openaiPresetExpensive: { set: 'gpt-6.3-astra' },
      minimaxMiddleAndSmall: ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash'],
      minimaxBig: 'MiniMax-M4',
    });
  });

  it('gives the MiniMax-only settings defaults the same big and small models', () => {
    expect(getMiniMaxDefaultsApi().workhorses).toEqual({
      expensive: 'MiniMax-M4',
      mid: 'MiniMax-M3.1-Flash',
      cheap: 'MiniMax-M3.1-Flash',
    });
  });
});
