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
  /** The prompt left the terminal and no hook reported the call: denied, interrupted, edited, or the report was lost. */
  | 'outcome unknown';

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
  const tool = record.toolName ?? 'a tool';
  emit({
    source: 'dashboard',
    level: 'info',
    audience: 'timeline',
    // The name is in the message because activity search reads only that, and a conversation may have no issue.
    message: record.answer === 'outcome unknown'
      ? `${record.subject}: permission prompt for ${tool} closed in ${record.via} after ${waited}, outcome unknown`
      : `${record.subject}: permission for ${tool} ${record.answer} through ${record.via} after ${waited}`,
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
