import { describe, expect, it } from 'vitest';

import { mergeConfigs, stripProjectSecurity } from '../../config-yaml.js';

describe('config-yaml integrations block (PAN-6147)', () => {
  it('defaults Linear delegation to off', () => {
    const { config } = mergeConfigs(null);
    expect(config.integrations).toEqual({ linear: { delegation: false } });
  });

  it('turns Linear delegation on from a global layer', () => {
    const { config } = mergeConfigs({ integrations: { linear: { delegation: true } } });
    expect(config.integrations.linear.delegation).toBe(true);
  });

  it('throws on a non-boolean delegation value, naming the key', () => {
    expect(() =>
      // @ts-expect-error — exercising runtime validation of bad input
      mergeConfigs({ integrations: { linear: { delegation: 'yes' } } }),
    ).toThrow(/integrations\.linear\.delegation must be true or false/);
  });

  it('throws when integrations is not a mapping', () => {
    // @ts-expect-error — exercising runtime validation of bad input
    expect(() => mergeConfigs({ integrations: [] })).toThrow(/integrations must be a mapping/);
  });

  it('a project-layer integrations block is stripped by stripProjectSecurity (D-15)', () => {
    const stripped = stripProjectSecurity({ integrations: { linear: { delegation: true } }, jev: {} });
    expect(stripped).toEqual({ jev: {} });

    const { config } = mergeConfigs(stripped);
    expect(config.integrations.linear.delegation).toBe(false);
  });
});
