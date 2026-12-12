/**
 * PAN-6447: the overdeck/test pass description names the gates that actually
 * ran, instead of always claiming "typecheck+lint".
 */
import { describe, expect, it } from 'vitest';

import { verificationPassDescription } from '../../../../src/lib/cloister/verification-status-text.js';

describe('verificationPassDescription', () => {
  it('names the gates that ran and appends the CI tests suffix', () => {
    expect(verificationPassDescription(['install', 'typecheck'], true)).toBe(
      'Verification gate passed (install+typecheck; tests run on CI)',
    );
  });

  it('names the gates that ran with no CI suffix when tests ran locally', () => {
    expect(verificationPassDescription(['typecheck', 'lint', 'test'], false)).toBe(
      'Verification gate passed (typecheck+lint+test)',
    );
  });

  it('says "no local gates" when nothing ran', () => {
    expect(verificationPassDescription([], true)).toBe('Verification gate passed (no local gates; tests run on CI)');
  });

  it('caps the result at 140 characters', () => {
    const names = Array.from({ length: 40 }, (_, i) => `name${String(i).padStart(6, '0')}`);
    expect(names.every((name) => name.length === 10)).toBe(true);
    const result = verificationPassDescription(names, true);
    expect(result.length).toBeLessThanOrEqual(140);
  });
});
