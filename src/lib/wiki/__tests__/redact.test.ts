import { describe, expect, it } from 'vitest';

import {
  REDACTION_CHUNK_CHARS,
  redactInChunks,
  secretPatternsIn,
  splitForRedaction,
} from '../redact.js';

function buildMixedText(totalChars: number): string {
  const lines: string[] = [];
  let produced = 0;
  let i = 0;
  while (produced < totalChars) {
    const len = 10 + (i % 50);
    lines.push('x'.repeat(len));
    produced += len + 1;
    i++;
  }
  return `${lines.join('\n')}\n`;
}

describe('splitForRedaction', () => {
  it('splitForRedaction round-trips', () => {
    const text = buildMixedText(100_000);
    expect(splitForRedaction(text).join('')).toBe(text);
  });

  it('splitForRedaction keeps chunks at or under the limit for short lines', () => {
    const text = buildMixedText(80_000);
    const chunks = splitForRedaction(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(REDACTION_CHUNK_CHARS);
    }
  });

  it('a long line is cut at whitespace, not inside a key', () => {
    const fakeKey = ['sk', 'ant', 'k'.repeat(24)].join('-');
    const prefix = 'w '.repeat(15_995); // exactly 31,990 chars, ends with a space
    const suffix = ` ${'w '.repeat(3_990)}`;
    const longLine = prefix + fakeKey + suffix;

    const chunks = splitForRedaction(longLine);
    expect(chunks.join('')).toBe(longLine);

    const chunksContainingKey = chunks.filter((c) => c.includes(fakeKey));
    expect(chunksContainingKey).toHaveLength(1);

    const redacted = redactInChunks(longLine);
    expect(redacted).not.toContain(fakeKey);
  });

  it('a PEM block that straddles the boundary is redacted', () => {
    const fillerLineLen = 100;
    const linesNeeded = Math.floor(31_000 / (fillerLineLen + 1));
    const filler = `${Array.from({ length: linesNeeded }, () => 'f'.repeat(fillerLineLen)).join('\n')}\n`;

    const pemLabel = 'RSA PRIVATE KEY';
    const beginLine = `-----BEGIN ${pemLabel}-----`;
    const base64Line = 'Q'.repeat(76);
    const bodyLines = Array.from({ length: 38 }, () => base64Line);
    const endLine = `-----END ${pemLabel}-----`;
    const pemBlock = `${[beginLine, ...bodyLines, endLine].join('\n')}\n`;

    const text = filler + pemBlock;
    const chunks = splitForRedaction(text);
    expect(chunks.join('')).toBe(text);

    const redacted = redactInChunks(text);
    expect(redacted).toContain('[REDACTED_PRIVATE_KEY]');
    expect(redacted).not.toContain(base64Line);
  });
});

describe('secretPatternsIn', () => {
  it('secretPatternsIn names the pattern and never the value', () => {
    const fakeKey = ['sk', 'ant', 'k'.repeat(24)].join('-');
    const text = `Here is a key: ${fakeKey} and nothing else.`;

    const patterns = secretPatternsIn(text);

    expect(patterns).toContain('api-key');
    expect(JSON.stringify(patterns)).not.toContain(fakeKey);
  });
});
