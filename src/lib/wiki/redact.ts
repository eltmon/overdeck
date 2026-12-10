import { findSecretMatches, redactSensitiveText } from '../secret-redaction.js';

export const REDACTION_CHUNK_CHARS = 32_000;
export const REDACTION_CHUNK_HARD_CHARS = 60_000;

function readLine(text: string, start: number): { line: string; next: number } {
  const nl = text.indexOf('\n', start);
  const end = nl === -1 ? text.length : nl + 1;
  return { line: text.slice(start, end), next: end };
}

function cutLongLine(line: string): { piece: string; rest: string } {
  const searchLimit = Math.min(REDACTION_CHUNK_CHARS, line.length);
  let cutPos = -1;
  for (let k = searchLimit - 1; k >= 0; k--) {
    const ch = line[k];
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      cutPos = k;
      break;
    }
  }
  if (cutPos === -1) {
    return { piece: line.slice(0, REDACTION_CHUNK_CHARS), rest: line.slice(REDACTION_CHUNK_CHARS) };
  }
  return { piece: line.slice(0, cutPos + 1), rest: line.slice(cutPos + 1) };
}

/**
 * Split text into chunks per the D8 rules; joining the result returns the input unchanged.
 */
export function splitForRedaction(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let inPem = false;
  let pos = 0;

  while (pos < text.length) {
    const read = readLine(text, pos);
    pos = read.next;
    let line = read.line;

    if (line.includes('-----BEGIN ')) inPem = true;
    const closesPem = line.includes('-----END ');

    while (line.length > 0) {
      const prospective = current.length + line.length;
      if (prospective <= REDACTION_CHUNK_CHARS) {
        current += line;
        line = '';
        break;
      }
      if (inPem && prospective <= REDACTION_CHUNK_HARD_CHARS) {
        current += line;
        line = '';
        break;
      }
      if (current.length > 0) {
        chunks.push(current);
        current = '';
        continue;
      }
      const { piece, rest } = cutLongLine(line);
      chunks.push(piece);
      line = rest;
    }

    if (closesPem) inPem = false;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * redactSensitiveText over each chunk of splitForRedaction, joined.
 */
export function redactInChunks(text: string): string {
  return splitForRedaction(text).map(redactSensitiveText).join('');
}

/**
 * findSecretMatches over the whole text (never chunked: a credential split by a
 * chunk boundary must still be found, so this is the real backstop for ingest's
 * post-redaction check and for lint's secret-suspected rule). Returns the
 * pattern names found, in order, de-duplicated. Never returns matched text.
 */
export function secretPatternsIn(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of findSecretMatches(text)) {
    if (!seen.has(match.pattern)) {
      seen.add(match.pattern);
      result.push(match.pattern);
    }
  }
  return result;
}
