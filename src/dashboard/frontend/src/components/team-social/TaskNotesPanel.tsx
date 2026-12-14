/**
 * One task's team notes (PAN-6521 FR-1, FR-3, D-4, D-7, D-14): the Work drawer's Team tab for the host operator,
 * and the Notes disclosure and inbox rows on a teammate's `/team` page.
 *
 * It reads `GET /api/team/projects/:projectKey/issues/:issueId/notes` every NOTES_REFETCH_MS and shows the notes
 * oldest first (author, local time, body as plain text with resolved `@mentions` emphasized), who else has the task
 * open right now, and the reader's own Follow, Pin and Snooze controls. An editor (or the host) writes a note in the
 * composer; Post or Ctrl/Cmd+Enter sends it with one `clientNoteId` per draft, kept after a failure so a retry never
 * stores the note twice, and replaced after a success. A viewer reads only.
 *
 * States: loading; empty; a 404 (the project is not shared); a 401 or 403 (every note removed, access denied); a
 * first load that fails shows the host's sentence (or "The host is unreachable.") and Try again; a refetch that
 * fails after one successful load keeps the notes, says the host is unreachable and turns every control off until a
 * refetch succeeds. While mounted it sends presence heartbeats (`usePresenceHeartbeat`).
 *
 * Notes are for people: nothing here reaches an agent. Bodies render as text, never as Markdown or HTML.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import {
  failureSentence,
  fetchTaskNotes,
  isDeniedError,
  isNotSharedError,
  loginOf,
  NOTE_MAX_CHARS,
  postSubscription,
  postTaskNote,
  teamSocialKeys,
  usePresenceHeartbeat,
  type NoteView,
  type SubscriptionView,
} from './teamSocialApi';

export const NOTES_REFETCH_MS = 10_000;

const MUTED = 'text-[11px] text-muted-foreground';
const TEXT = 'text-[13px] text-foreground';
const LINK_BUTTON_CLASS = 'self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-50 aria-pressed:font-semibold';
const PRIMARY_BUTTON_CLASS = 'self-start rounded bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground disabled:opacity-50';
const SELECT_CLASS = 'rounded-md border border-input bg-background px-2 py-1 text-[11px] text-foreground disabled:opacity-50';
const NOT_SHARED_TEXT = 'This project is not shared with a team.';
const DENIED_TEXT = "You do not have access to this project's notes.";
const MENTION_TOKEN = /(^|[^A-Za-z0-9_@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;

const SNOOZE_CHOICES: ReadonlyArray<{ value: string; label: string; ms: number }> = [
  { value: '1h', label: '1 hour', ms: 3_600_000 },
  { value: '4h', label: '4 hours', ms: 4 * 3_600_000 },
  { value: '1d', label: '1 day', ms: 24 * 3_600_000 },
  { value: '1w', label: '1 week', ms: 7 * 24 * 3_600_000 },
];

function newClientNoteId(): string {
  return globalThis.crypto.randomUUID();
}

/** The body as text, with each resolved mention emphasized. Never HTML. */
function noteBody(note: NoteView): ReactNode[] {
  const logins = new Set(note.mentions.map((mention) => mention.login.toLowerCase()));
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of note.body.matchAll(MENTION_TOKEN)) {
    const login = match[2] ?? '';
    if (!logins.has(login.toLowerCase())) continue;
    const start = (match.index ?? 0) + (match[1] ?? '').length;
    if (start > last) parts.push(note.body.slice(last, start));
    parts.push(
      <span key={start} className="font-medium text-foreground">
        @{login}
      </span>,
    );
    last = start + login.length + 1;
  }
  if (last < note.body.length) parts.push(note.body.slice(last));
  return parts;
}

function SubscriptionControls(props: { subscription: SubscriptionView; off: boolean; change: (body: { follow?: boolean; pin?: boolean; snoozeUntil?: string | null }) => void }) {
  const { subscription, off } = props;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className={LINK_BUTTON_CLASS} aria-pressed={subscription.following} disabled={off} onClick={() => props.change({ follow: !subscription.following })}>
        {subscription.following ? 'Following' : 'Follow'}
      </button>
      <button type="button" className={LINK_BUTTON_CLASS} aria-pressed={subscription.pinned} disabled={off} onClick={() => props.change({ pin: !subscription.pinned })}>
        {subscription.pinned ? 'Pinned' : 'Pin'}
      </button>
      {subscription.snoozedUntil ? (
        <>
          <span className={MUTED}>Snoozed until {new Date(subscription.snoozedUntil).toLocaleString()}</span>
          <button type="button" className={LINK_BUTTON_CLASS} disabled={off} onClick={() => props.change({ snoozeUntil: null })}>
            Unsnooze
          </button>
        </>
      ) : (
        <select
          aria-label="Snooze"
          className={SELECT_CLASS}
          value=""
          disabled={off}
          onChange={(event) => {
            const choice = SNOOZE_CHOICES.find((item) => item.value === event.target.value);
            if (choice) props.change({ snoozeUntil: new Date(Date.now() + choice.ms).toISOString() });
          }}
        >
          <option value="">Not snoozed</option>
          {SNOOZE_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

export function TaskNotesPanel({ projectKey, issueId, audience }: { projectKey: string | null; issueId: string; audience: 'operator' | 'member' }) {
  const notes = useQuery({
    queryKey: teamSocialKeys.notes(projectKey ?? '', issueId),
    queryFn: () => fetchTaskNotes(projectKey ?? '', issueId),
    enabled: projectKey !== null,
    refetchInterval: NOTES_REFETCH_MS,
    retry: false,
  });
  usePresenceHeartbeat(projectKey, issueId.toUpperCase());
  const [draft, setDraft] = useState('');
  const [clientNoteId, setClientNoteId] = useState(newClientNoteId);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);

  if (projectKey === null || isNotSharedError(notes.error)) return <span className={TEXT}>{NOT_SHARED_TEXT}</span>;
  if (isDeniedError(notes.error)) return <span role="alert" className={TEXT}>{DENIED_TEXT}</span>;
  if (notes.isPending) return <span className={MUTED}>Loading notes…</span>;
  if (!notes.data) {
    return (
      <div className="flex flex-col gap-1">
        <span role="alert" className={TEXT}>{failureSentence(notes.error)}</span>
        <button type="button" className={LINK_BUTTON_CLASS} onClick={() => void notes.refetch()}>
          Try again
        </button>
      </div>
    );
  }

  const data = notes.data;
  const offline = notes.error !== null;
  const off = offline || busy;
  const key = projectKey;

  async function changeSubscription(body: { follow?: boolean; pin?: boolean; snoozeUntil?: string | null }) {
    setBusy(true);
    setAlert(null);
    try {
      await postSubscription(key, issueId, body);
    } catch (error) {
      setAlert(failureSentence(error));
    }
    setBusy(false);
    void notes.refetch();
  }

  async function post() {
    const text = draft.trim();
    if (text === '' || off) return;
    setBusy(true);
    setAlert(null);
    try {
      const reply = await postTaskNote(key, issueId, { clientNoteId, body: draft });
      setClientNoteId(newClientNoteId());
      if (reply.duplicate && reply.note.body !== text) {
        // An earlier try was stored before the draft was edited: keep the edit under a new id instead of dropping it.
        setAlert('Your earlier version of this note was already posted. Press Post again to add this text as a new note.');
      } else {
        setDraft('');
      }
    } catch (error) {
      // The same clientNoteId goes with the retry, so the host never stores this draft twice.
      setAlert(failureSentence(error));
    }
    setBusy(false);
    void notes.refetch();
  }

  return (
    <section className="flex flex-col gap-3" aria-label={`Team notes for ${issueId}`} data-audience={audience}>
      {offline ? (
        <span role="status" className={TEXT}>
          {`The host is unreachable. Showing notes from ${new Date(notes.dataUpdatedAt).toLocaleTimeString()}. Posting is off until it reconnects.`}
        </span>
      ) : null}
      <SubscriptionControls subscription={data.subscription} off={off} change={(body) => void changeSubscription(body)} />
      {data.viewers.length > 0 ? <span className={MUTED}>Here now: {data.viewers.map((viewer) => `@${loginOf(viewer.principal)}`).join(', ')}</span> : null}
      {alert ? <span role="alert" className="text-[11px] text-destructive">{alert}</span> : null}
      {data.notes.length === 0 ? (
        <span className={MUTED}>No notes yet.</span>
      ) : (
        <ol className="flex flex-col gap-2" aria-label="Notes">
          {data.notes.map((note) => (
            <li key={note.id} className="flex flex-col gap-0.5 border-b border-border pb-2">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-[11px] font-medium text-foreground">@{loginOf(note.author)}</span>
                <time className={MUTED} dateTime={note.createdAt}>
                  {new Date(note.createdAt).toLocaleString()}
                </time>
              </div>
              <p className={TEXT} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {noteBody(note)}
              </p>
            </li>
          ))}
        </ol>
      )}
      {data.canPost ? (
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void post();
          }}
        >
          <textarea
            aria-label="Note"
            className="min-h-[4rem] w-full rounded border border-border bg-background px-2 py-1 text-[13px] text-foreground disabled:opacity-50"
            maxLength={NOTE_MAX_CHARS}
            value={draft}
            disabled={offline}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void post();
              }
            }}
          />
          <span className={MUTED}>Mention a teammate with @login.</span>
          <button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={off || draft.trim() === ''}>
            Post
          </button>
        </form>
      ) : (
        <span className={MUTED}>Viewers can read notes but not write them.</span>
      )}
      <span className={MUTED}>Notes are for people. Agents never read them.</span>
    </section>
  );
}
