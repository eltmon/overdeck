/**
 * PAN-8191 WI-3: `/bots?send=<address>`: sends an issue or a pull request to a bot.
 *
 * The server says which managed bots can take it and why the others cannot (`GET /api/managed-bots/work/targets`), so
 * this page keeps no rule of its own. A managed bot gets the work in a new chat, which opens at once and links back. If
 * an agent works on the issue already, that agent gets it. A connected client has no chat here: it gets a bounded task
 * (`BotTaskDialog.tsx`) with the same limits as from "Send a task" and `pan bot tell`.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_CHAT_MAX_FILES, MANAGED_BOT_WORK_NOTE_MAX, MANAGED_BOT_WORK_TARGET_MAX, type ManagedBotWork, type ManagedBotWorkChoices } from '@overdeck/contracts';

import { IssueAnchor } from '../issue-link/IssueAnchor';
import {
  ANYWHERE_MCP_RELAY_QUERY_KEY,
  ANYWHERE_PUBLIC_MCP_QUERY_KEY,
  loadMcpRelay,
  loadMcpSignIns,
  loadPublicMcp,
  MCP_SIGN_INS_QUERY_KEY,
  type McpSignIn,
} from '../Settings/anywhere/anywhereApi';
import { AccessTokensForbiddenError } from '../Settings/sections/accessTokensShared';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { machineFacts } from './botModel';
import { BotTaskDialog } from './BotTaskDialog';
import { BotTaskList } from './BotTaskList';
import { botDisplayName, taskTargetFamilies } from './botTaskModel';
import { goToBots, MANAGED_BOT_CHATS_QUERY_KEY, ManagedBotChatError } from './managedBotChatsApi';
import { useHabitsOf } from './managedBotSurfacesApi';
import { sendManagedBotWork, useManagedBotWorkChoices } from './managedBotWorkApi';
import { ManagedBotWorkOfId, WorkTargetLink } from './work-progress';

const BUTTON = `${formStyles.button} max-md:min-h-11`;
const PRIMARY = `${formStyles.primaryButton} max-md:min-h-11`;
const HINT = 'text-sm text-muted-foreground';

/** On the Bots page: for a pull request, or an issue that no list of Overdeck shows. */
export function SendManagedBotWorkEntry() {
  return (
    <section aria-labelledby="bot-send-heading" className="mt-6">
      <h2 id="bot-send-heading" className="text-base font-medium text-foreground">Send work</h2>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className={`min-w-0 flex-1 basis-64 ${HINT}`}>Send an issue or a pull request to a bot. In the menu of an issue it is “Send to bot”.</p>
        <button type="button" className={BUTTON} onClick={() => goToBots({ send: '' })}>Send to bot</button>
      </div>
    </section>
  );
}

function AddressForm() {
  const [address, setAddress] = useState('');
  return (
    <form className="mt-4" onSubmit={(event) => { event.preventDefault(); if (address.trim() !== '') goToBots({ send: address.trim() }, { replace: true }); }}>
      <label className={formStyles.field}>
        <span className={formStyles.label}>Address or ID</span>
        <input autoFocus required className={`${formStyles.input} max-md:min-h-11`} maxLength={MANAGED_BOT_WORK_TARGET_MAX} placeholder="https://github.com/owner/repository/pull/12" value={address} onChange={(event) => setAddress(event.target.value)} />
      </label>
      <p className={`mt-2 ${HINT}`}>An issue or a pull request of GitHub or GitLab, or an issue of Jira or Linear, in a project of Overdeck. For an issue of Rally, type its ID, such as US100.</p>
      <button type="submit" className={`${PRIMARY} mt-4`}>Go on</button>
    </form>
  );
}

/** Where it goes, before it is sent. */
function destinationOf({ issueId, mode, running }: ManagedBotWorkChoices): string {
  if (running) return `An agent works on ${issueId} already, so it gets this. No second one starts.`;
  if (mode === 'investigate') return 'Opens a new chat with the bot. No issue of Overdeck stands behind it, so the bot reads and reports, and changes no code.';
  return `Opens a new chat with the bot. A change goes through ${issueId} and its review. The bot asks you before it starts.`;
}

type Option = { readonly id: string; readonly name: string; readonly refusal: string | null };

/** One list for each computer, and one for the clients that are only connected. */
function groupsOf(choices: ManagedBotWorkChoices, clients: readonly McpSignIn[]): readonly { name: string; options: Option[] }[] {
  const byHost = Map.groupBy(choices.bots, ({ hostId }) => hostId);
  const hosts = [...byHost.values()].map((bots) => ({
    name: bots[0]!.hostLabel === null ? 'Bots' : `Bots on ${plain(bots[0]!.hostLabel)}`,
    options: bots.map(({ botId, name, refusal }) => ({ id: botId, name: plain(name), refusal: refusal?.error ?? null })),
  }));
  const connected = clients.map(({ clientId, clientName }) => ({ id: `client:${clientId}`, name: plain(botDisplayName(clientName)), refusal: null }));
  return connected.length === 0 ? hosts : [...hosts, { name: 'Connected clients', options: connected }];
}

function BotChoice({ name, options, chosen, disabled, onChoose }: { name: string; options: readonly Option[]; chosen: string | null; disabled: boolean; onChoose: (id: string) => void }) {
  const base = useId();
  return (
    <div role="group" aria-label={name} className="mt-2">
      <p aria-hidden="true" className="text-xs text-muted-foreground">{name}</p>
      <div className="mt-1 divide-y divide-border rounded-md border border-border">
        {options.map(({ id, name: label, refusal }) => (
          <div key={id}>
            <label className={`flex items-start gap-3 px-3 py-2 text-sm max-md:min-h-11 ${refusal === null ? 'text-foreground' : 'text-muted-foreground'}`}>
              <input type="radio" name="bot" className="mt-0.5 h-4 w-4 shrink-0 accent-primary" checked={chosen === id} disabled={disabled || refusal !== null} aria-describedby={refusal === null ? undefined : `${base}-${id}`} onChange={() => onChoose(id)} />
              <span className="min-w-0 break-words">{label}</span>
            </label>
            {refusal !== null && <p id={`${base}-${id}`} className="px-3 pb-2 pl-10 text-xs text-muted-foreground">{refusal}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

function Files({ files, disabled, onFiles }: { files: readonly File[]; disabled: boolean; onFiles: (files: readonly File[]) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const [tooMany, setTooMany] = useState<string | null>(null);
  const take = (added: readonly File[]) => {
    const room = MANAGED_BOT_CHAT_MAX_FILES - files.length;
    const left = added.slice(room).map(({ name }) => name).join(', ');
    setTooMany(left === '' ? null : `Up to ${MANAGED_BOT_CHAT_MAX_FILES} files go with it. Not added: ${left}`);
    onFiles([...files, ...added.slice(0, room)]);
  };
  return (
    <div className="mt-3">
      <input ref={picker} type="file" multiple hidden aria-label="Files" onChange={(event) => { take([...(event.target.files ?? [])]); event.target.value = ''; }} />
      <button ref={add} type="button" className={BUTTON} disabled={disabled} onClick={() => picker.current?.click()}>Add files</button>
      {files.length > 0 && (
        <ul aria-label="Files to send" className="mt-2 flex flex-wrap gap-2 text-xs text-foreground">
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`} className="flex max-w-full items-center gap-2 rounded-md border border-border bg-card py-1 pl-2 pr-1">
              <span className="min-w-0 truncate">{file.name}</span>
              <button type="button" className={BUTTON} aria-label={`Remove ${file.name}`} disabled={disabled} onClick={() => { setTooMany(null); onFiles(files.filter((other) => other !== file)); add.current?.focus(); }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {tooMany && <p role="alert" className="mt-2 break-words text-sm text-destructive">{tooMany}</p>}
    </div>
  );
}

/** The task of a connected client: the dialog of the Bots page, with the address already in it. */
function ConnectedClientTask({ signIn, text, onClose, onSent }: { signIn: McpSignIn; text: string; onClose: () => void; onSent: () => void }) {
  const publicMcp = useQuery({ queryKey: ANYWHERE_PUBLIC_MCP_QUERY_KEY, queryFn: loadPublicMcp, retry: false, networkMode: 'always' });
  const relay = useQuery({ queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY, queryFn: loadMcpRelay, retry: false, networkMode: 'always' });
  // Before that the dialog would say that files cannot be sent.
  if (!publicMcp.isFetched || !relay.isFetched) return <p role="status" className={`mt-3 ${HINT}`}>Opening the task…</p>;
  const facts = machineFacts({ account: null, status: null, publicMcp: publicMcp.data, relay: relay.data, addonRefused: false });
  return <BotTaskDialog signIn={signIn} facts={facts} startText={text} onClose={onClose} onSent={onSent} />;
}

type Sent = { readonly kind: 'agent'; readonly work: ManagedBotWork } | { readonly kind: 'client'; readonly signIn: McpSignIn };

/** Only what did not open a chat. The keyboard goes to the sentence, because the button is gone. */
function SentNotice({ sent }: { sent: Sent }) {
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => { notice.current?.focus(); }, []);
  if (sent.kind === 'client') {
    const name = plain(botDisplayName(sent.signIn.clientName));
    return (
      <div className="mt-4">
        <p ref={notice} tabIndex={-1} role="status" className="text-sm text-foreground">{name} has the task. Its report shows here and on the Bots page.</p>
        <BotTaskList clientId={sent.signIn.clientId} id="sent-bot-tasks" />
      </div>
    );
  }
  const { work } = sent;
  return (
    <div className="mt-4">
      <p ref={notice} tabIndex={-1} role="status" className="text-sm text-foreground">
        The agent of {work.issueId} has it and takes it into account. {work.issueId !== null && <IssueAnchor issueId={work.issueId} tab="conversation" agentId={work.agentId ?? undefined} className="text-primary underline-offset-2 hover:underline">Open the agent</IssueAnchor>}
      </p>
      <div className="mt-3"><ManagedBotWorkOfId workId={work.id} /></div>
    </div>
  );
}

function SendForm({ address, choices, clients, onSent }: { address: string; choices: ManagedBotWorkChoices; clients: readonly McpSignIn[]; onSent: (sent: Sent) => void }) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<readonly File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isTaskOpen, setIsTaskOpen] = useState(false);
  const { target, mode, running } = choices;
  const groups = groupsOf(choices, clients);
  const free = groups.flatMap(({ options }) => options.filter(({ refusal }) => refusal === null));
  // A bot that went away is not replaced by another one: the person would not see it.
  const chosen = free.find(({ id }) => id === picked)?.id ?? (picked === null && free.length === 1 ? free[0]!.id : null);
  const habits = useHabitsOf(chosen !== null && !chosen.startsWith('client:') ? chosen : undefined);
  // Until the person says it, the habits of the chosen bot do (PAN-8200).
  const [said, setSaid] = useState<{ workers?: boolean; track?: boolean }>({});
  const workers = said.workers ?? habits.delegation;
  const track = said.track ?? habits.tracking;
  const client = clients.find(({ clientId }) => `client:${clientId}` === chosen) ?? null;

  async function send(botId: string) {
    const from = window.location.search;
    setBusy(true);
    setError(null);
    const answer = await sendManagedBotWork(botId, { target: address, note, files: running ? [] : files, workers, track });
    if (!answer.ok) {
      setBusy(false);
      return setError(answer.failure.error);
    }
    const work = answer.value;
    if (work.chatId === null) return onSent({ kind: 'agent', work });
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    // Not when the person has gone somewhere else meanwhile. Back leads to the issue and not to a form that was sent.
    if (window.location.search === from) goToBots({ bot: work.botId, chat: work.chatId }, { replace: true });
  }

  function submit() {
    if (busy) return;
    if (chosen === null) return setError('Choose a bot.');
    if (client) return setIsTaskOpen(true);
    void send(chosen);
  }

  if (groups.length === 0) {
    return (
      <div className="mt-4">
        <p className={HINT}>You have no bot yet.</p>
        <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({})}>Create a bot</button>
      </div>
    );
  }
  return (
    <>
      <form className="mt-4" aria-label="Send to bot" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <fieldset>
          <legend className="text-sm font-medium text-foreground">Bot</legend>
          {groups.map(({ name, options }, index) => <BotChoice key={`${index}-${name}`} name={name} options={options} chosen={chosen} disabled={busy} onChoose={(id) => { setPicked(id); setError(null); }} />)}
          {free.length === 0 && <p className="mt-2 text-sm text-foreground">No bot can take it now.</p>}
        </fieldset>
        {client && <p className={`mt-4 ${HINT}`}>A connected client gets a task with the address and your note. In the next step you can change the text, name up to 4 files by their full path, and set when it expires.</p>}
        <label className={`${formStyles.field} mt-4`}>
          <span className={formStyles.label}>Note (optional)</span>
          <textarea className={formStyles.textarea} rows={4} maxLength={MANAGED_BOT_WORK_NOTE_MAX} disabled={busy} value={note} onChange={(event) => setNote(event.target.value)} />
        </label>
        {!client && (
          <>
            {!running && <Files files={files} disabled={busy} onFiles={setFiles} />}
            {!running && mode === 'change' && (
              <>
                <label className="mt-3 flex items-center gap-3 text-sm text-foreground max-md:min-h-11">
                  <input type="checkbox" className="h-4 w-4 shrink-0 accent-primary" checked={workers} disabled={busy} onChange={(event) => setSaid({ ...said, workers: event.target.checked })} />
                  The bot may ask for workers
                </label>
                <label className="mt-1 flex items-center gap-3 text-sm text-foreground max-md:min-h-11">
                  <input type="checkbox" className="h-4 w-4 shrink-0 accent-primary" checked={track} disabled={busy} onChange={(event) => setSaid({ ...said, track: event.target.checked })} />
                  Keep an item for it in the list of the bot
                </label>
              </>
            )}
            <p data-testid="bot-work-destination" className={`mt-4 ${HINT}`}>{destinationOf(choices)}</p>
          </>
        )}
        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="submit" className={PRIMARY} disabled={busy || free.length === 0}>{busy ? 'Sending…' : client ? 'Write the task…' : running ? 'Send to the agent' : 'Send'}</button>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => window.history.back()}>Cancel</button>
        </div>
      </form>
      {client && isTaskOpen && (
        <ConnectedClientTask
          signIn={client}
          text={[`${target.kind === 'issue' ? 'Issue' : 'Pull request'} ${target.ref}${target.url === null ? '' : `: ${target.url}`}`, note.trim()].filter(Boolean).join('\n\n')}
          onClose={() => setIsTaskOpen(false)}
          onSent={() => onSent({ kind: 'client', signIn: client })}
        />
      )}
    </>
  );
}

/** `target`: the address or the ID; '' asks for it. */
export function SendManagedBotWork({ target }: { target: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const choices = useManagedBotWorkChoices(target);
  const signIns = useQuery({ queryKey: MCP_SIGN_INS_QUERY_KEY, queryFn: loadMcpSignIns, retry: false, networkMode: 'always' });
  const families = taskTargetFamilies((signIns.data ?? []).map((row) => ({ kind: 'sign-in', row })));
  const clients = (signIns.data ?? []).filter(({ familyId }) => families.has(familyId));
  // Whoever comes from a menu has lost the button they used.
  useEffect(() => { if (target !== '') heading.current?.focus(); }, [target]);
  // The target itself was refused: what the page knew before does not hold any more.
  const isRefused = choices.error instanceof ManagedBotChatError && choices.error.code !== 'unreachable' && choices.error.code !== null;
  const known = isRefused ? undefined : choices.data;

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4" data-testid="send-bot-work">
      <h1 ref={heading} tabIndex={-1} className="text-xl font-medium text-foreground">Send to bot</h1>
      {target === '' && <AddressForm />}
      {target !== '' && choices.isPending && <p className={`mt-2 ${HINT}`}>Looking for bots that can take it…</p>}
      {choices.isError && sent === null && (
        <div className="mt-2">
          <p role="alert" className="break-words text-sm text-destructive">{known ? 'This may be old.' : `Cannot send ${plain(target)}.`} {choices.error.message}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={BUTTON} onClick={() => void choices.refetch()}>Try again</button>
            {!known && <button type="button" className={BUTTON} onClick={() => goToBots({ send: '' }, { replace: true })}>Use another address</button>}
          </div>
        </div>
      )}
      {known && <p className="mt-1 break-words text-sm text-foreground">{known.target.kind === 'issue' ? 'The issue' : 'The pull request'} <WorkTargetLink target={known.target} issueId={known.issueId} /></p>}
      {signIns.isError && known && !(signIns.error instanceof AccessTokensForbiddenError) && <p role="alert" className="mt-2 text-sm text-destructive">Could not load the connected clients. {signIns.error.message}</p>}
      {known && (sent ? <SentNotice sent={sent} /> : <SendForm address={target} choices={known} clients={clients} onSent={setSent} />)}
    </main>
  );
}
