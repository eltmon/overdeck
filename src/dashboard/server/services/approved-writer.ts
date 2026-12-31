/**
 * How a prompt names the writer of a message that the gate let through (PAN-7881). The name comes from
 * outside and stands beside Overdeck's own words, so it is one short line without control or direction
 * characters and without the quotes that close it.
 */
import type { ApprovedMessage } from './approval-gate.js';

const NAME_MAX_CHARS = 80;

export function safeWriterName(name: string | null): string | null {
  const line = (name ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029"]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX_CHARS).trim();
  return line === '' ? null : line;
}

/** `Slack user U2 ("Mia"), approved by the owner of this Overdeck`. After a countdown nobody may have read it (PAN-8246). */
export function approvedWriter(service: string, { id, name, automatic }: ApprovedMessage['writer']): string {
  const line = safeWriterName(name);
  const by = automatic ? 'let through automatically by a rule of the owner, who may not have read it' : 'approved by the owner of this Overdeck';
  return `${service} user ${id}${line === null ? '' : ` ("${line}")`}, ${by}`;
}
