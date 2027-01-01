/**
 * PAN-8197 WI-3: a step at a connected account, so that the operator sees what they approve: who gets a mail, what changes in a document or an
 * event, and who can open the file.
 *
 * The approval covers the arguments of the step, so each of them is on the screen. What has no words of its own here is shown under its own
 * name. All of it is shown as text.
 */
import type { ReactNode } from 'react';
import type { ManagedBotWaitingEffect } from '@overdeck/contracts';

import { plain } from './bot-text';
import { appWords, askedFor } from './managedBotAppsApi';
import { NoteDiff } from './NoteDiff';

type Tool = ManagedBotWaitingEffect['tool'];
type Args = Readonly<Record<string, unknown>>;

/** What Overdeck's own operations are called in a sentence, and what a "no" leaves behind. */
const STEPS: Readonly<Record<string, readonly [name: string, afterNo: string]>> = {
  gmail_draft: ['a new mail draft', 'No draft was written.'],
  gmail_send_draft: ['sending a mail', 'Nothing was sent. The draft stays in Gmail.'],
  calendar_create_event: ['a new event', 'No event was made.'],
  calendar_change_event: ['a change to an event', 'The event stays as it is.'],
  calendar_delete_event: ['deleting an event', 'The event stays.'],
  docs_edit: ['a change to a document', 'The document stays as it is.'],
  docs_append: ['an addition to a document', 'The document stays as it is.'],
  sheets_write: ['a change to a sheet', 'The sheet stays as it is.'],
};
const ownStep = (tool: Tool) => (tool?.vendor.startsWith('google/') && Object.hasOwn(STEPS, tool.operation) ? STEPS[tool.operation]! : null);

/** A connected tool is known by its name. Its `resource` is only the id of what was allowed (PAN-8189). */
export function stepName({ effect, tool }: ManagedBotWaitingEffect): string {
  if (tool) return ownStep(tool)?.[0] ?? `${plain(tool.operation)} of ${plain(tool.vendor)}`;
  if (effect.action !== 'app.connect') return effect.action;
  const { kind, access } = askedFor(effect.resource);
  return `the account ${plain(appWords(kind, access).title)}`;
}
export const afterNo = ({ tool }: ManagedBotWaitingEffect): string => ownStep(tool)?.[1] ?? '';

const LABELS: Readonly<Record<string, string>> = {
  account: 'Account', from: 'From', to: 'To', cc: 'Copy to', bcc: 'Hidden copy to', replyTo: 'Answers go to', subject: 'Subject', isReply: 'Is an answer', reply: 'Answers the mail', text: 'Text', textWithFormat: 'Text with format, as the receiver can see it', links: 'Addresses behind links and pictures',
  files: 'Files', draft: 'Draft', calendar: 'Calendar', event: 'Event', series: 'Repeats', title: 'Title', start: 'Start', end: 'End', timeZone: 'Time zone', location: 'Place', description: 'Description', guests: 'Guests', tellGuests: 'Google writes to the guests',
  name: 'File', file: 'Id of the file', whoCanOpenIt: 'Who can open it', range: 'Cells',
};
const ORDER = Object.keys(LABELS);

function words(value: unknown): string {
  if (value === '' || (Array.isArray(value) && value.length === 0)) return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value.join('\n');
  return JSON.stringify(value, null, 2);
}
const isRecord = (value: unknown): value is Args => typeof value === 'object' && value !== null && !Array.isArray(value);
const rowsOf = (cells: unknown): string => (Array.isArray(cells) ? cells.map((row) => JSON.stringify(row)).join('\n') : words(cells));

/** What is there now and what comes instead, and the arguments that this shows. */
function changeOf({ before, after, change, values, find, replace, textBefore, textAfter, text }: Args, operation: string): { readonly before: string; readonly after: string; readonly shows: readonly string[] } | null {
  if (operation === 'docs_edit' && typeof find === 'string' && typeof replace === 'string') {
    const [head, tail] = [words(textBefore ?? '') === 'None' ? '' : String(textBefore), words(textAfter ?? '') === 'None' ? '' : String(textAfter)];
    return { before: `${head}${find}${tail}`, after: `${head}${replace}${tail}`, shows: ['find', 'replace', 'textBefore', 'textAfter'] };
  }
  if (operation === 'docs_append' && typeof before === 'string' && typeof text === 'string') return { before, after: `${before}${text}`, shows: ['before', 'text'] };
  if (operation === 'sheets_write') return { before: rowsOf(before), after: rowsOf(values), shows: ['before', 'values'] };
  if (!isRecord(before)) return null;
  const lines = (event: Args): string => Object.entries(event).map(([key, value]) => `${LABELS[key] ?? key}: ${words(value)}`).join('\n');
  if (!isRecord(after)) return { before: lines(before), after: '', shows: ['before'] };
  // What is written is `change`. It is left out only when `after` says each word of it; a time zone, for example, it does not say.
  const isShown = isRecord(change) && Object.entries(change).every(([key, value]) => JSON.stringify(value) === JSON.stringify(after[key]));
  return { before: lines(before), after: lines(after), shows: ['before', 'after', ...(isShown ? ['change'] : [])] };
}

export function StepDetails({ args: json, tool, label }: { args: string | null; tool: Tool; label: string }): ReactNode {
  const args = JSON.parse(json ?? '{}') as Args;
  const isOwn = ownStep(tool) !== null;
  const change = isOwn && tool ? changeOf(args, tool.operation) : null;
  const rows = Object.entries(args).filter(([key]) => !change?.shows.includes(key));
  // First what is read first. Names that are not known here come last.
  const place = (key: string): number => (ORDER.includes(key) ? ORDER.indexOf(key) : ORDER.length);
  if (isOwn) rows.sort(([a], [b]) => place(a) - place(b));
  if (rows.length === 0 && !change) return null;
  return (
    <>
      {rows.length > 0 && (
        <div role="region" aria-label={`Details of ${label}`} tabIndex={0} className="mt-2 max-h-80 overflow-auto rounded-md border border-border bg-card p-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
          {rows.map(([key, value]) => (
            <div key={key} className="mb-2 last:mb-0">
              <p className="text-xs text-muted-foreground">{isOwn && LABELS[key] ? LABELS[key] : plain(key)}</p>
              <pre className="whitespace-pre-wrap break-words font-mono text-xs text-foreground">{plain(isOwn ? words(value) : typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre>
            </div>
          ))}
        </div>
      )}
      {change && (
        <>
          <p className="mt-2 text-xs text-muted-foreground">What changes</p>
          <NoteDiff label={`What changes: ${label}`} before={change.before} after={change.after} />
        </>
      )}
    </>
  );
}
