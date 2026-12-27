import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGE_RULE } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';
import { mergeConfigs } from '../config-yaml.js';

describe('ui.theme configuration (PAN-3410)', () => {
  it('defaults to broadsheet when unset', () => {
    const { config } = mergeConfigs({});
    expect(config.ui.theme).toBe('broadsheet');
  });

  it.each(DESIGN_LANGUAGE_IDS)('round-trips %s', (theme) => {
    const { config } = mergeConfigs({ ui: { theme } });
    expect(config.ui.theme).toBe(theme);
  });

  it('throws a loud error naming ui.theme and the allowed values for an invalid value', () => {
    for (const theme of ['neon', 'toString', 'xbrief']) {
      expect(() => mergeConfigs({ ui: { theme: theme as never } })).toThrow(
        `config.yaml: ui.theme ${DESIGN_LANGUAGE_RULE}`,
      );
    }
  });
});
