/**
 * PAN-7057: one timeline activity row for each permission prompt that was
 * answered: who waited, on which tool, for how long, the answer, the path it
 * came through and when. The command is never written, because it can hold
 * secrets.
 */
import { formatPermissionWait } from '@overdeck/contracts';

import { emitActivityEntry, type EmitActivityOptions } from './activity-logger.js';

export type RecordedPermissionAnswer =
  | 'allowed once'
  | 'allowed always'
  | 'allowed'
  | 'denied'
  /** A prompt that left the terminal and whose call never ran: Claude Code does not say which. */
  | 'denied or interrupted';

/** The path of an answer typed into the session's own terminal. */
export const TERMINAL_ANSWER_PATH = 'the terminal';

export interface PermissionAnswerRecord {
  /** The conversation name or agent id. */
  subject: string;
  kind: 'conversation' | 'agent';
  issueId?: string | null;
  toolName: string | null;
  since: string;
  answeredAt: string;
  answer: RecordedPermissionAnswer;
  via: string;
}

export type EmitPermissionAnswer = (entry: EmitActivityOptions) => unknown;

export function recordPermissionAnswer(record: PermissionAnswerRecord, emit: EmitPermissionAnswer = emitActivityEntry): void {
  const waited = formatPermissionWait(Date.parse(record.answeredAt) - Date.parse(record.since));
  emit({
    source: 'dashboard',
    level: 'info',
    audience: 'timeline',
    message: `Permission for ${record.toolName ?? 'a tool'} ${record.answer} through ${record.via} after ${waited}`,
    details: [
      `${record.kind === 'agent' ? 'Agent' : 'Conversation'}: ${record.subject}`,
      `Tool: ${record.toolName ?? 'unknown'}`,
      `Waited: ${waited} (since ${record.since})`,
      `Answer: ${record.answer}`,
      `Through: ${record.via}`,
      `Answered: ${record.answeredAt}`,
    ].join('\n'),
    ...(record.issueId ? { issueId: record.issueId } : {}),
    ...(record.kind === 'conversation' ? { link: `/conv/${record.subject}` } : {}),
  });
}
