/**
 * PAN-6231: `sanitizePanePasteText` is applied to every message before it is
 * pasted or typed into an agent's terminal pane.
 */
import { hasPromptControlCharacter } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { sanitizePanePasteText } from '../pane-paste-text.js';

const REPLACEMENT = '\uFFFD';

describe('sanitizePanePasteText', () => {
  it('replaces the ESC of a bracketed-paste end marker', () => {
    expect(sanitizePanePasteText('before\x1b[201~after')).toBe(`before${REPLACEMENT}[201~after`);
  });

  it('replaces the ESC of a bracketed-paste start marker', () => {
    expect(sanitizePanePasteText('\x1b[200~text')).toBe(`${REPLACEMENT}[200~text`);
  });

  it('replaces NUL, ESC, DEL and other C0 controls', () => {
    expect(sanitizePanePasteText('a\x00b\x1bc\x7fd\x03e\x15f\x08g')).toBe(
      `a${REPLACEMENT}b${REPLACEMENT}c${REPLACEMENT}d${REPLACEMENT}e${REPLACEMENT}f${REPLACEMENT}g`,
    );
  });

  it('replaces C1 controls, including the single-character CSI', () => {
    expect(sanitizePanePasteText('a\u009b201~b\u0080c\u009fd')).toBe(
      `a${REPLACEMENT}201~b${REPLACEMENT}c${REPLACEMENT}d`,
    );
  });

  it('turns a carriage return, alone or before a newline, into one newline', () => {
    expect(sanitizePanePasteText('one\r\ntwo\rthree\n')).toBe('one\ntwo\nthree\n');
    expect(sanitizePanePasteText('a\r\r\nb')).toBe('a\n\nb');
  });

  it('keeps tab and newline', () => {
    expect(sanitizePanePasteText('col1\tcol2\nrow2\n\n')).toBe('col1\tcol2\nrow2\n\n');
  });

  it('leaves ordinary Unicode and emoji untouched', () => {
    const text = 'naïve café — 日本語 \u00a0 🛠️ 👩‍💻 ✓';
    expect(sanitizePanePasteText(text)).toBe(text);
  });

  it('leaves no control character other than tab and newline in any input', () => {
    const every = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).join('');
    // eslint-disable-next-line no-control-regex
    expect(sanitizePanePasteText(every)).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
  });

  it('agrees with the shared-prompt check on which characters are replaced', () => {
    for (let code = 0; code < 0x100; code += 1) {
      const char = String.fromCharCode(code);
      const replaced = sanitizePanePasteText(char) === REPLACEMENT;
      expect(hasPromptControlCharacter(char), `U+${code.toString(16).padStart(4, '0')}`).toBe(replaced);
    }
  });
});
