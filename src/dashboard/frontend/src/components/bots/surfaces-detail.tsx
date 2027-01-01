/**
 * PAN-8200 WI-2: the page of one managed bot: who it is, where it runs and as what, and its tabs. See docs/managed-bots/surfaces.md.
 *
 * Every tab is the page that owns its part, so nothing is kept or decided twice. What a tab lacks for one bot stands below it: the grants
 * under "Access", the accounts people ask it from under "Connections".
 *
 * When Overdeck or the computer of the bot does not answer, the last known state stays on the screen and is called that. What would start or
 * change something at the bot is off then, and what stops it is not.
 */
import { type ReactNode, useEffect, useRef } from 'react';
import { type ManagedBotEntry } from '@overdeck/contracts';

import { isPhonePage } from '../../lib/phonePage';
import { HARNESS_OPTIONS } from '../shared/ModelPicker';
import formStyles from '../shared/ModalForm.module.css';
import { BotAvatar } from './BotAvatar';
import { grantText } from './authority-review';
import { plain, touchable } from './bot-text';
import { AVAILABILITY, tasksText } from './identity-create';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { type BotsTarget, goToBots, useBotsAddress } from './managedBotChatsApi';
import { useManagedBotRoutes } from './managedBotRoutesApi';
import { useBotDirectory } from './managedBotSurfacesApi';
import { accountOf } from './routes-form';

const BUTTON = `${formStyles.button} ${touchable}`;
const SECTION = 'mx-auto w-full max-w-3xl px-6 pb-8 max-md:px-4';

/** In the order on the page. `view` null are the chats. */
const TABS: readonly (readonly [name: string, view: NonNullable<BotsTarget['view']> | null])[] = [
  ['Home', 'home'], ['Chats', null], ['Work', 'work'], ['Activity', 'activity'], ['Automations', 'automations'], ['Connections', 'apps'], ['Memory', 'memory'], ['Access', 'people'], ['Usage', 'upkeep'],
];

/** What the page knows when it cannot be sure, and what goes on anyway. Null when all is as it should be. */
export function lastKnown(bot: Pick<ManagedBotEntry, 'name' | 'status' | 'hostLabel' | 'availability' | 'inFlight'>, isOverdeckAway: boolean, readAt: number): string | null {
  const known = `${bot.status}, ${bot.inFlight === 0 ? 'no task' : tasksText(bot.inFlight)} in flight`;
  if (isOverdeckAway) return `Overdeck does not answer. Last known at ${new Date(readAt).toLocaleTimeString([], { timeStyle: 'short' })}: ${known}.`;
  const away = AVAILABILITY[bot.availability];
  if (away !== null) return `${bot.hostLabel} is ${away}. Last known: ${known}. You can pause or archive ${bot.name} now. What starts or changes it waits until ${bot.hostLabel} is back.`;
  if (bot.status === 'paused') return `${bot.name} is paused and starts nothing.${bot.inFlight === 0 ? '' : ` ${tasksText(bot.inFlight)} in flight, handed to it before the pause.`}`;
  return null;
}

function Header({ bot }: { bot: ManagedBotEntry }) {
  const away = AVAILABILITY[bot.availability];
  const { harness, model, effort } = bot.runtime;
  return (
    <div className="flex items-center gap-3 px-4 pt-3">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground"><BotAvatar avatar={bot.avatar} /></span>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 text-sm">
          <span className="font-medium text-foreground">{bot.name}</span>
          <span className="text-muted-foreground">@{bot.handle}</span>
          {bot.status !== 'active' && (
            <span className={`inline-flex h-5 items-center rounded-md border px-1.5 text-xs font-medium ${bot.status === 'paused' ? 'badge-bg-warning badge-border-warning text-warning-foreground' : 'badge-bg-muted border-border text-muted-foreground'}`}>
              {bot.status === 'paused' ? 'Paused' : 'Archived'}
            </span>
          )}
        </p>
        <p data-testid="bot-runs-as" className="break-words text-xs text-muted-foreground">
          {[`${bot.hostLabel}${away === null ? '' : ` (${away})`}`, HARNESS_OPTIONS.find(({ id }) => id === harness)?.label ?? harness, model, effort].join(' · ')}
        </p>
      </div>
    </div>
  );
}

function Tabs({ bot, view }: { bot: ManagedBotEntry; view: string | null }) {
  const listRef = useRef<HTMLUListElement>(null);
  // `job` is reached from Home and leads back there.
  const at = view === 'job' ? 'home' : view;
  // On a narrow page the tab of the address can be outside the row.
  useEffect(() => { listRef.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [at]);
  return (
    <nav aria-label={`Pages of ${bot.name}`} className="border-b border-border">
      <ul ref={listRef} className="flex gap-1 overflow-x-auto px-3 pt-1">
        {TABS.map(([name, target]) => (
          <li key={name} className="shrink-0">
            <button
              type="button"
              aria-current={target === at ? 'page' : undefined}
              className={`border-b-2 px-2 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary ${touchable} ${target === at ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
              onClick={() => goToBots({ bot: bot.id, ...(target === null ? {} : { view: target }) })}
            >
              {name}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Who may ask the bot without an invitation. They are given and taken away with the requests, in one place. */
function GrantsOfBot({ botId }: { botId: string }) {
  const { data } = useManagedBotAuthority();
  if (!data) return null;
  const grants = data.grants.filter((grant) => grant.botId === botId);
  return (
    <section aria-labelledby="bot-grants-heading" className={SECTION}>
      <h2 id="bot-grants-heading" className="text-base font-medium text-foreground">Who may ask it</h2>
      <p className="mt-1 text-sm text-muted-foreground">Whoever may ask cannot approve a step. Only you do.</p>
      {grants.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">Only you.</p> : (
        <ul aria-label="Who may ask it" className="mt-2 divide-y divide-border rounded-lg border border-border">
          {grants.map((grant) => (
            <li key={grant.id} className="break-words px-4 py-3 text-sm text-foreground">{plain(grant.principal.label)}<span className="block text-xs text-muted-foreground">{grantText(grant)}</span></li>
          ))}
        </ul>
      )}
      <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({ view: 'approvals' })}>Requests and access</button>
    </section>
  );
}

/** The accounts of connected chats from which people reach the bot. Only the operator may see them. */
function AccountsOfBot({ botId }: { botId: string }) {
  const { data } = useManagedBotRoutes();
  if (!data) return null;
  const routes = data.routes.filter((route) => route.botId === botId);
  return (
    <section aria-labelledby="bot-accounts-heading" className={SECTION}>
      <h2 id="bot-accounts-heading" className="text-base font-medium text-foreground">Where people ask it from</h2>
      {routes.length === 0 ? <p className="mt-1 text-sm text-muted-foreground">No account is connected to it.</p> : (
        <ul aria-label="Where people ask it from" className="mt-2 divide-y divide-border rounded-lg border border-border">
          {routes.map((route) => (
            <li key={route.id} className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
              <span className="min-w-0 flex-1 basis-48 break-words">{accountOf(route)}<span className="block text-xs text-muted-foreground">{route.requesters.length} may ask from there</span></span>
              <button type="button" className={BUTTON} aria-label={`Change ${accountOf(route)}`} onClick={() => goToBots({ view: 'accounts', route: route.id })}>Change</button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({ view: 'accounts' })}>All connected accounts</button>
    </section>
  );
}

/** `children` is the page of the tab. It stays the same element while the bot is still loading, so nothing in it is lost. */
export function DetailManagedBotSurfaces({ botId, children }: { botId: string; children: ReactNode }) {
  const { view, chat } = useBotsAddress();
  const directory = useBotDirectory();
  const bot = directory.data?.bots.find((entry): entry is ManagedBotEntry => entry.kind === 'managed' && entry.id === botId);
  const known = bot ? lastKnown(bot, directory.isError, directory.dataUpdatedAt) : null;
  const isChat = view === null;
  // The header of the phone shell names the bot and leads back to its pages. The room belongs to the messages.
  const isBare = isChat && chat !== null && isPhonePage();
  return (
    <div data-testid="bot-detail" className={isChat ? 'flex h-full min-h-0 flex-col' : ''}>
      <div className="shrink-0">
        {bot && !isBare && <Header bot={bot} />}
        {known && <p role="status" data-testid="bot-last-known" className="px-4 pt-2 text-sm text-foreground">{known}</p>}
        {bot && !isBare && <Tabs bot={bot} view={view} />}
      </div>
      <div className={isChat ? `min-h-0 flex-1 ${isBare ? 'pb-[env(safe-area-inset-bottom)]' : ''}` : ''}>{children}</div>
      {view === 'people' && <GrantsOfBot botId={botId} />}
      {view === 'apps' && <AccountsOfBot botId={botId} />}
    </div>
  );
}
