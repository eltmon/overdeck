/**
 * PAN-8220: allow the people of a new Slack channel or Google Chat space right where the notice is
 * pressed. `NeedsYouDialogHost` renders it for a decision with a `chatPlace`.
 *
 * Nobody is checked at the start, because allowing is a decision for each person. Looking at the list
 * does not end the notice; **Add people**, **Not now** and the **Close** of a place where everybody is
 * allowed do. The names of the place and of its people are text of others and render as React text only.
 */
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChatPlaceNoticeRow } from '@overdeck/contracts';

import { chatPlaceTitle } from '../lib/selectors/needsYou';
import { HowToAsk } from './chat/chatTies/HowToAsk';
import { headline } from './ChatPlaceCard';
import { type AddPeopleTarget, addPeoplePath, openAddPeople } from './Settings/anywhere/addPeopleLink';
import { apiError, isOk } from './Settings/anywhere/anywhereApi';
import { loadMembers, matches, membersQueryKey, truncatedText } from './Settings/anywhere/IntegrationAllowlist';
import {
  CHAT_PLACES_QUERY_KEY, endChatPlace, INTEGRATIONS_QUERY_KEY, type IntegrationInstallRow, type IntegrationMember, type IntegrationsResponse, loadIntegrations, PROVIDER_NAMES, setAllowlist,
} from './Settings/anywhere/integrationsApi';
import { Modal } from './shared/Modal';
import formStyles from './shared/ModalForm.module.css';

/** Above this many people a box to filter them stands over the list. */
const FILTER_ABOVE = 10;
const NO_ANSWER = 'Could not reach the dashboard';

const names = new Intl.ListFormat('en-GB');

function allowedLine(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? '1 person is allowed already.' : `${count} people are allowed already.`;
}

function PeopleChoice({ people, checked, disabled, onToggle }: {
  people: readonly IntegrationMember[];
  checked: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (id: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const shown = people.length > FILTER_ABOVE ? people.filter((person) => matches(person, filter)) : people;
  return (
    <div className={formStyles.field}>
      {people.length > FILTER_ABOVE ? (
        <input type="text" className={formStyles.input} placeholder="Filter people" aria-label="Filter people" value={filter} onChange={(event) => setFilter(event.target.value)} />
      ) : null}
      <ul aria-label="People to allow" className="max-h-64 overflow-y-auto rounded-md border border-border">
        {shown.map((person) => (
          <li key={person.id}>
            <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-[13px] hover:bg-accent">
              <input type="checkbox" className="mt-0.5 shrink-0 accent-primary" checked={checked.has(person.id)} disabled={disabled} onChange={() => onToggle(person.id)} />
              <span className="min-w-0 flex-1 break-words text-foreground">
                {person.name}
                {person.displayName && person.displayName !== person.name ? <span className="text-muted-foreground"> ({person.displayName})</span> : null}
              </span>
            </label>
          </li>
        ))}
        {shown.length === 0 ? <li className="px-3 py-2 text-[13px] text-muted-foreground">No person matches.</li> : null}
      </ul>
    </div>
  );
}

/** Why the people cannot be read by way of this connection, or null. */
function connectionProblem(data: IntegrationsResponse, install: IntegrationInstallRow | undefined, provider: ChatPlaceNoticeRow['provider']): string | null {
  if (data.installs === null) return data.installsError?.message ?? 'Overdeck could not read its connections.';
  if (!install) return `This ${PROVIDER_NAMES[provider]} connection is no longer there.`;
  if (install.target.thisMachine) return null;
  return `Only ${install.target.label ?? 'the machine that receives its messages'} can read who is there. Open Overdeck there to add people.`;
}

export function ChatPlaceDialog({ notice, onClose }: { notice: ChatPlaceNoticeRow; onClose: () => void }) {
  const { provider, workspaceId, place } = notice;
  const target: AddPeopleTarget = { provider, workspaceId, place };
  const queryClient = useQueryClient();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<readonly string[] | null>(null);

  const integrations = useQuery({ queryKey: INTEGRATIONS_QUERY_KEY, queryFn: loadIntegrations });
  const install = integrations.data?.installs?.find((row) => row.provider === provider && row.workspaceId === workspaceId);
  const readable = install?.target.thisMachine === true;
  const members = useQuery({
    queryKey: membersQueryKey(provider, workspaceId, place),
    queryFn: () => loadMembers(provider, workspaceId, place),
    enabled: readable,
  });

  const allowed = new Set(install ? [install.installer.id, ...install.allowlist.map((user) => user.id)] : []);
  const everybody = members.data?.members ?? [];
  const left = everybody.filter((person) => !allowed.has(person.id));
  const chosen = left.filter((person) => checked.has(person.id));
  const truncated = members.data?.truncated === true;

  const problem = integrations.data ? connectionProblem(integrations.data, install, provider) : integrations.error?.message ?? null;
  // An empty list says nothing about who is there: the person who mentioned Overdeck would be in it.
  const unread = problem ?? (members.data ? (everybody.length === 0 ? 'Overdeck could not see who is there.' : null) : members.error?.message ?? null);
  const nobodyLeft = members.data !== undefined && left.length === 0 && !truncated;

  /** Ends the notice; the reason when that failed. */
  const endNotice = async (): Promise<string | null> => {
    const result = await endChatPlace(target).catch(() => null);
    if (result === null) return NO_ANSWER;
    if (!isOk(result)) return apiError(result);
    void queryClient.invalidateQueries({ queryKey: CHAT_PLACES_QUERY_KEY });
    return null;
  };

  const endAndClose = async () => {
    setBusy(true);
    setError(null);
    const failure = await endNotice();
    setBusy(false);
    if (failure === null) onClose();
    else setError(failure);
  };

  const add = async () => {
    setBusy(true);
    setError(null);
    const result = await setAllowlist(provider, workspaceId, { add: chosen.map(({ id, name }) => ({ id, name })), remove: [] }).catch(() => null);
    if (result !== null && isOk(result)) {
      const { installs } = result.body;
      queryClient.setQueryData<IntegrationsResponse>(INTEGRATIONS_QUERY_KEY, (old) => (old ? { ...old, installs, installsError: null } : old));
      setAdded(chosen.map((person) => person.name));
      // The people are allowed either way. When this fails the notice stays, and Not now ends it.
      await endNotice();
    } else {
      setError(result === null ? NO_ANSWER : apiError(result));
    }
    setBusy(false);
  };

  const tryAgain = () => {
    void integrations.refetch();
    if (readable) void members.refetch();
  };

  const toggle = (id: string) => {
    const next = new Set(checked);
    if (!next.delete(id)) next.add(id);
    setChecked(next);
  };

  const reading = integrations.isFetching || members.isFetching;
  const notNow = <button type="button" className={formStyles.button} disabled={busy} onClick={() => void endAndClose()}>Not now</button>;
  let body: ReactNode;
  let footer: ReactNode;
  if (added !== null) {
    body = (
      <>
        <p role="status" className={formStyles.text}>{names.format(added)} can use Overdeck there now.</p>
        <HowToAsk provider={provider} />
      </>
    );
    footer = <button type="button" className={formStyles.primaryButton} onClick={onClose}>Done</button>;
  } else if (unread !== null) {
    body = <p role="alert" className={formStyles.text}>{unread}</p>;
    footer = (
      <>
        {notNow}
        <a
          href={addPeoplePath(target)}
          className={formStyles.button}
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onClose();
            openAddPeople(target);
          }}
        >
          Open in Settings
        </a>
        <button type="button" className={formStyles.primaryButton} disabled={reading} onClick={tryAgain}>{reading ? 'Reading…' : 'Try again'}</button>
      </>
    );
  } else if (nobodyLeft) {
    body = <p className={formStyles.text}>Everybody there is allowed already.</p>;
    footer = <button type="button" className={formStyles.primaryButton} disabled={busy} onClick={() => void endAndClose()}>Close</button>;
  } else {
    const line = allowedLine(everybody.length - left.length);
    body = members.data ? (
      <>
        {left.length > 0 ? <PeopleChoice people={left} checked={checked} disabled={busy} onToggle={toggle} /> : null}
        {line ? <p className={formStyles.hint}>{line}</p> : null}
        {truncated ? <p className={formStyles.hint}>{truncatedText(provider, place)}</p> : null}
      </>
    ) : <p role="status" className={formStyles.hint}>Loading people…</p>;
    footer = (
      <>
        {notNow}
        <button type="button" className={formStyles.primaryButton} disabled={busy || chosen.length === 0} onClick={() => void add()}>{busy ? 'Saving…' : 'Add people'}</button>
      </>
    );
  }

  return (
    <Modal
      title={chatPlaceTitle(notice)}
      onClose={onClose}
      // The X ends nothing, so it must not have the name of the Close button that ends the notice.
      closeLabel="Close dialog"
      pinned={error === null ? undefined : <div role="alert" className={formStyles.error}>{error}</div>}
      footer={footer}
    >
      <div className={formStyles.form} data-testid="chat-place-dialog">
        <p className={formStyles.text}>{headline(notice)}.{added === null && !nobodyLeft ? ' People there can use it once you allow them.' : ''}</p>
        {body}
      </div>
    </Modal>
  );
}
