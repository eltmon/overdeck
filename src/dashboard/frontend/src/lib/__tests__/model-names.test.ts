/** PAN-6714 model-short-name: shortModelLabel lives here, the leaf model-name module. */
import { describe, expect, it } from 'vitest';
import { shortModelLabel } from '../model-names';

describe('shortModelLabel (PAN-6714 model-short-name.ac1)', () => {
  it('strips the Claude prefix and the trailing context note', () => {
    expect(shortModelLabel('Claude Opus 5.5 (1M context)')).toBe('Opus 5.5');
  });

  it('strips a trailing context note from a non-Claude label', () => {
    expect(shortModelLabel('GPT-6.3 Astra (272K context)')).toBe('GPT-6.3 Astra');
  });

  it('leaves a label with neither prefix nor suffix unchanged', () => {
    expect(shortModelLabel('GPT-5.5')).toBe('GPT-5.5');
  });
});
