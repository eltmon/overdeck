/**
 * The allowlist editor of one Linear or Slack install or Google Chat connection (PAN-6528 WI-8, FR-4,
 * FR-6; PAN-6603 WI-2; PAN-7720).
 *
 * The installer is always allowed and has no Remove button. **Add people** opens a member picker
 * only on the install's target machine: the member list needs the install's access token,
 * which overdeck.ai gives only to that machine (D-6), and for Google Chat it answers only that machine.
 * The people of Google Chat are those of the spaces where Overdeck was used. Elsewhere it says where to go instead. Every
 * edit is one allowlist request; its answer is the account's installs, handed to `onInstalls`.
 * With a `place` (PAN-7895, `addPeopleLink.ts`) the picker is open by itself and shows the people of that
 * channel or space; **Show everybody** gives the whole list. Once those people are shown, the notice of the
 * place in "Needs you" ends.
 * After an Allow in Slack or Google Chat it offers the text to post there (PAN-8019 FR-2).
 * Linear, Slack and Google names are third-party text and render as React text only.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { IntegrationUser } from '@overdeck/contracts';

import { isChatInstall } from '../../chat/chatTies/chatTiesApi';
import { HowToAsk } from '../../chat/chatTies/HowToAsk';
import { useAddPeopleStore } from './addPeopleLink';
import { apiError, isOk } from './anywhereApi';
import { CHAT_PLACES_QUERY_KEY, endChatPlace, fetchMembers, PROVIDER_NAMES, setAllowlist, type IntegrationInstallRow, type IntegrationMember, type IntegrationMembersResponse } from './integrationsApi';

/** `INTEGRATION_ALLOWLIST_MAX` in `@overdeck/contracts`. */
const ALLOWLIST_MAX = 200;
const MATCHES_SHOWN = 50;

/** Google Chat only: no space has mentioned Overdeck yet. */
const NOBODY_YET = 'Nobody to choose from yet. Add Overdeck to a Google Chat space and mention it there, then open this again.';

/** What a list that was cut off says; for Slack the CLI can add a person the list leaves out. */
export function truncatedText(provider: string, place: string | null): string {
  if (provider === 'google-chat' && place !== null) return 'Showing only some of the people of this space.';
  if (provider === 'google-chat') {
    return 'Showing only some of the people, from the spaces where Overdeck was used last. For somebody else, mention Overdeck in a space with them, then open this again.';
  }
  return provider === 'slack'
    ? 'Showing only some of the people. Add anyone else with pan integrations allow <member id> --name <name>.'
    : 'Showing the first 1000 members';
}

const buttonClass = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50';
const removeButtonClass = 'shrink-0 rounded-md border border-border px-2 py-0.5 text-xs text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50';

export function membersQueryKey(provider: string, workspaceId: string, place: string | null) {
  return ['anywhere-integration-members', provider, workspaceId, place] as const;
}

export async function loadMembers(provider: string, workspaceId: string, place: string | null): Promise<IntegrationMembersResponse> {
  const result = await fetchMembers(provider, workspaceId, place);
  if (isOk(result)) return result.body;
  const message = apiError(result);
  toast.error(message);
  throw new Error(message);
}

export function matches(member: IntegrationMember, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (needle === '') return true;
  return member.name.toLowerCase().includes(needle) || member.displayName.toLowerCase().includes(needle);
}

/** Whose people the picker shows, when they are those of one place. */
function placeHeading(provider: string, name: string | null | undefined): string {
  if (name) return `People of “${name}”`;
  return provider === 'slack' ? 'People of this channel' : 'People of this space';
}

interface PickerProps {
  readonly install: IntegrationInstallRow;
  /** One channel or space, or null for everybody. */
  readonly place: string | null;
  readonly allowed: ReadonlySet<string>;
  readonly busy: boolean;
  onAllow(user: IntegrationUser): void;
  onShowEverybody(): void;
  onClose(): void;
}

function MemberPicker({ install, place, allowed, busy, onAllow, onShowEverybody, onClose }: PickerProps) {
  const [filter, setFilter] = useState('');
  const { data, error, isLoading } = useQuery({
    queryKey: membersQueryKey(install.provider, install.workspaceId, place),
    queryFn: () => loadMembers(install.provider, install.workspaceId, place),
    // An empty list is read again when it opens again: its text asks the person to do just that.
    staleTime: (query) => (query.state.data?.members.length === 0 ? 0 : 60_000),
  });
  const { provider, workspaceId } = install;
  const shown = (data?.members ?? []).filter((member) => matches(member, filter)).slice(0, MATCHES_SHOWN);
  // A list without a row has shown nobody, so its notice stays.
  const placeShown = place !== null && !error && shown.length > 0;
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!placeShown || place === null || (provider !== 'slack' && provider !== 'google-chat')) return;
    // When it fails the notice stays, and it has its own button.
    void endChatPlace({ provider, workspaceId, place })
      .then(() => queryClient.invalidateQueries({ queryKey: CHAT_PLACES_QUERY_KEY }))
      .catch(() => undefined);
  }, [placeShown, provider, workspaceId, place, queryClient]);
  const inputId = `integration-members-filter-${install.workspaceId}`;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  return (
    <div data-testid="integration-member-picker" onKeyDown={handleKeyDown} className="mt-2 rounded-md border border-border p-2">
      {place === null ? null : (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
          <h4 className="min-w-0 break-words text-xs font-medium text-foreground">{placeHeading(install.provider, data?.place?.name)}</h4>
          <button type="button" onClick={onShowEverybody} className={buttonClass}>
            Show everybody
          </button>
        </div>
      )}
      <label htmlFor={inputId} className="block text-xs text-muted-foreground mb-1">
        Filter members
      </label>
      <input
        id={inputId}
        type="text"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        autoFocus
        className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
      />
      {isLoading ? (
        <p className="text-xs text-muted-foreground pt-2">Loading members…</p>
      ) : error ? (
        <p className="text-xs text-destructive pt-2 break-words">Could not load members: {(error as Error).message}</p>
      ) : (
        <>
          {data?.truncated ? <p className="text-xs text-muted-foreground pt-2 break-words">{truncatedText(install.provider, place)}</p> : null}
          {shown.length === 0 ? (
            <p className="text-xs text-muted-foreground pt-2 break-words">{install.provider === 'google-chat' && data?.members.length === 0 ? NOBODY_YET : 'No member matches.'}</p>
          ) : (
            <ul className="pt-1">
              {shown.map((member) => {
                const isAllowed = allowed.has(member.id);
                return (
                  <li key={member.id} className="flex items-center justify-between gap-2 py-1">
                    <span className="min-w-0 flex-1 break-words text-xs text-foreground">
                      {member.name}
                      {member.displayName && member.displayName !== member.name ? (
                        <span className="text-muted-foreground"> ({member.displayName})</span>
                      ) : null}
                    </span>
                    {isAllowed ? (
                      <button type="button" disabled className={buttonClass}>
                        Allowed
                      </button>
                    ) : (
                      <button type="button" disabled={busy} onClick={() => onAllow({ id: member.id, name: member.name })} className={buttonClass}>
                        Allow {member.name}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

export interface IntegrationAllowlistProps {
  readonly install: IntegrationInstallRow;
  /** The place that the add-people store asks for on this install, or null. The picker is open while there is one. */
  readonly place?: string | null;
  onInstalls(installs: readonly IntegrationInstallRow[]): void;
}

/** Who may ask Overdeck for work: the installer, or the person who connected Google Chat, plus the allowlist. */
export function IntegrationAllowlist({ install, place = null, onInstalls }: IntegrationAllowlistProps) {
  const [opened, setOpened] = useState(false);
  const closePlace = useAddPeopleStore((s) => s.close);
  const open = opened || place !== null;
  const [busy, setBusy] = useState(false);
  const [offer, setOffer] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const allowed = new Set([install.installer.id, ...install.allowlist.map((user) => user.id)]);

  const edit = async (change: { add: readonly IntegrationUser[]; remove: readonly string[] }) => {
    setBusy(true);
    try {
      const result = await setAllowlist(install.provider, install.workspaceId, change);
      if (isOk(result)) {
        onInstalls(result.body.installs);
        if (change.add.length > 0) setOffer(true);
      } else toast.error(apiError(result));
    } catch (err) {
      toast.error((err as Error).message);
    }
    setBusy(false);
  };

  const show = (next: boolean) => {
    setOpened(next);
    if (place !== null) closePlace();
  };

  const close = () => {
    show(false);
    addButton.current?.focus();
  };

  const googleChat = install.provider === 'google-chat';
  const where = install.target.label ?? 'the machine this installation sends events to';

  return (
    <div data-testid="integration-allowlist" className="mt-2">
      <ul className="space-y-0.5">
        <li className="text-xs text-foreground break-words">{install.installer.name} ({googleChat ? 'connected' : 'installer'}, always allowed)</li>
        {install.allowlist.map((user) => (
          <li key={user.id} className="flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 break-words text-xs text-foreground">{user.name}</span>
            <button
              type="button"
              aria-label={`Remove ${user.name}`}
              disabled={busy}
              onClick={() => void edit({ add: [], remove: [user.id] })}
              className={removeButtonClass}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {offer && isChatInstall(install) ? (
        <div className="pt-2">
          <HowToAsk provider={install.provider} onClose={() => setOffer(false)} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-muted-foreground">
          {install.allowlist.length} of {ALLOWLIST_MAX} people besides the {googleChat ? 'connected person' : 'installer'}
        </span>
        <button ref={addButton} type="button" aria-expanded={open} onClick={() => show(!open)} className={buttonClass}>
          Add people
        </button>
      </div>
      <p className="pt-1 text-xs text-muted-foreground">What these people write waits in To approve.</p>
      {open ? (
        install.target.thisMachine ? (
          <MemberPicker
            key={place ?? ''}
            install={install}
            place={place}
            allowed={allowed}
            busy={busy}
            onAllow={(user) => void edit({ add: [user], remove: [] })}
            onShowEverybody={() => show(true)}
            onClose={close}
          />
        ) : (
          <p data-testid="integration-members-elsewhere" className="text-xs text-muted-foreground pt-2 break-words">
            Only {where} can read the {PROVIDER_NAMES[install.provider]} member list. Open Settings there to add people.
          </p>
        )
      ) : null}
    </div>
  );
}
