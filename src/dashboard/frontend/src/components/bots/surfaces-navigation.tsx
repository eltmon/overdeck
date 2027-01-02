/**
 * PAN-8200 WI-1: the bots, connected clients, rooms and folders of a person, beside every page of Bots. See docs/managed-bots/surfaces.md.
 *
 * Folders, order, pins and icons are kept for the person on the server (`surfaces-layout.ts`). Who may see what is not: the rows come
 * from the lists the server gives, and when it refuses them, the rows and what was read behind them go (`forgetLost`).
 *
 * The number at a row counts what this person has to decide there, each thing once, also for a folded folder. It opens a list of its own
 * below the row, so the folder stays folded. Nothing is decided in here: each line opens the step or the question with all it covers.
 *
 * Rows move with the mouse, with Alt and the arrow keys, and with the menu of the row.
 *
 * On a phone the list is the page without anything in its address, and the Back of the phone shell leads to it (`surfaces-phone.tsx`).
 */
import { type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type UseQueryResult, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Ellipsis, MessagesSquare, Plug, Plus } from 'lucide-react';
import { type BotDirectory, MANAGED_BOT_FOLDER_NAME_MAX, isManagedBotFolderName, type ManagedBotPlace, type ManagedBotPlaceKey, type ManagedBotWorkProgress } from '@overdeck/contracts';

import { UnreadMark } from '../CommandDeck/UnreadMark';
import { isPhonePage } from '../../lib/phonePage';
import { writeClipboard } from '../Settings/anywhere/connectMessage';
import { MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu';
import formStyles from '../shared/ModalForm.module.css';
import { plain, touchable } from './bot-text';
import { BotAvatar } from './BotAvatar';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { type BotsTarget, botsPath, goToBots, loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY, read, useBotsAddress } from './managedBotChatsApi';
import { useManagedBotItems } from './managedBotItemsApi';
import { BotDirectoryError, loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { MANAGED_BOT_WORK_QUERY_KEY } from './managedBotWorkApi';
import { useRooms } from './rooms-list';
import { type BotDecision, decisionsOf, find, type Found, forgetAll, forgetLost, roomPlace, roomTarget } from './surfaces-find';
import { useKeptScroll } from './surfaces-back';
import { BotIcon, IconForm } from './surfaces-icon';
import { addFolder, deleteFolder, foldFolder, folderKey, folderOf, type LayoutChange, moveBy, movePinBy, pin, pinBeside, putBeside, putInto, renameFolder, setIcon, shownIn, unpin, useBotLayout } from './surfaces-layout';

const BUTTON = `${formStyles.button} ${touchable}`;
/** The list and a page that can be read beside it. A 1440 px screen with the lists and the activity feed open has 718. */
const BOTH_MIN_PX = 700;
const FOUND_SHOWN = 40;

/** What a row shows of a bot, a client or a room. */
interface Thing {
  readonly key: ManagedBotPlaceKey;
  readonly name: string;
  /** In a word, when it is not as usual. */
  readonly note: string | null;
  readonly icon: ReactNode;
  readonly target: BotsTarget;
  readonly isCurrent: boolean;
  readonly unread: boolean;
  /** Its decisions carry the id of the bot. */
  readonly botId: string | null;
}

const isRefused = ({ error }: Pick<UseQueryResult<BotDirectory>, 'error'>): boolean => error instanceof BotDirectoryError && (error.status === 401 || error.status === 403);

function useSources() {
  const live = { refetchInterval: 5000, retry: false, networkMode: 'always' } as const;
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, ...live });
  // A query without data forgets its error with each new read. The refusal stands until a read succeeds.
  const [known, setKnown] = useState<string | null>(null);
  const refusal = isRefused(directory) ? directory.error?.message ?? '' : directory.isSuccess ? null : known;
  if (refusal !== known) setKnown(refusal);
  return {
    directory,
    /** What the server said when it refused the list; null while this person may see it. */
    refusal,
    chats: useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, ...live }),
    authority: useManagedBotAuthority(),
    items: useManagedBotItems(),
    rooms: useRooms(),
  };
}
type Sources = ReturnType<typeof useSources>;

function thingsOf({ directory, chats, rooms }: Sources, decisions: readonly BotDecision[], address: ReturnType<typeof useBotsAddress>): Map<ManagedBotPlaceKey, Thing> {
  const things: Thing[] = [];
  for (const bot of directory.data?.bots ?? []) {
    if (bot.kind === 'connected') {
      things.push({ key: `client:${bot.id}`, name: plain(bot.name), note: null, icon: <Plug aria-hidden="true" className="h-4 w-4" />, target: { client: bot.id }, isCurrent: address.client === bot.id, unread: false, botId: null });
      continue;
    }
    const isCurrent = address.bot === bot.id;
    if (bot.status === 'archived' && !isCurrent && !decisions.some(({ botId }) => botId === bot.id)) continue;
    const note = bot.status !== 'active' ? bot.status : bot.availability === 'available' ? null : bot.availability === 'connecting' ? 'connecting' : 'offline';
    things.push({
      key: `bot:${bot.id}`, name: bot.name, note, icon: <BotAvatar avatar={bot.avatar} />, target: { bot: bot.id, host: bot.hostId, view: 'home' }, isCurrent, botId: bot.id,
      unread: (chats.data ?? []).some(({ botId, unread }) => botId === bot.id && unread > 0),
    });
  }
  for (const room of rooms.data?.rooms ?? []) {
    const isCurrent = address.room === room.id;
    if (room.isClosed && !isCurrent) continue;
    things.push({ key: roomPlace(room), name: plain(room.name), note: room.isClosed ? 'closed' : null, icon: <MessagesSquare aria-hidden="true" className="h-4 w-4" />, target: roomTarget(room), isCurrent, unread: false, botId: null });
  }
  return new Map(things.map((thing) => [thing.key, thing]));
}

/** The arrow keys go through the rows, as in every list of Overdeck. */
function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (step === 0 || event.altKey || event.defaultPrevented) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-bot-row]')];
  const at = rows.findIndex((row) => row === document.activeElement);
  if (at === -1) return;
  event.preventDefault();
  rows[at + step]?.focus();
}

/** A row that moves is made again elsewhere in the list, and the keyboard goes on with it, or at the top when the row is gone. */
function focusRow(row: string): void {
  requestAnimationFrame(() => (document.querySelector<HTMLElement>(`[data-bot-row="${CSS.escape(row)}"]`) ?? document.querySelector<HTMLElement>('[data-bots-top]'))?.focus());
}

type Where = 'before' | 'after' | 'into';
const DROP: Record<Where, string> = { before: 'shadow-[inset_0_2px_0_var(--primary)]', after: 'shadow-[inset_0_-2px_0_var(--primary)]', into: 'ring-1 ring-inset ring-primary' };

interface RowMenuProps { name: string; anchor: HTMLButtonElement | null; onClose: () => void; children: ReactNode }
function RowMenu({ name, anchor, onClose, children }: RowMenuProps) {
  const anchorRef = { current: anchor };
  return createPortal(
    <>
      <MenuOverlay onClick={onClose} onContextMenu={(event) => { event.preventDefault(); onClose(); }} />
      <MenuSurface aria-label={name} className="fixed z-[1000]" anchorRef={anchorRef} anchorSide="bottom-end" returnFocusRef={anchorRef} onClose={onClose}>{children}</MenuSurface>
    </>,
    document.body,
  );
}

function FolderNameForm({ label, start, onSave, onClose }: { label: string; start: string; onSave: (name: string) => void; onClose: () => void }) {
  const [name, setName] = useState(start);
  const [isWrong, setIsWrong] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isManagedBotFolderName(name)) onSave(name.trim());
    else setIsWrong(true);
  };
  return (
    <form aria-label={label} className="my-1 space-y-2 rounded-md border border-border bg-background p-2" onSubmit={submit} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <label className="block text-xs text-muted-foreground">Name of the folder
        {/* The person asked for this field with the button before it. */}
        <input autoFocus className={`${formStyles.input} ${touchable} mt-1`} maxLength={MANAGED_BOT_FOLDER_NAME_MAX} value={name} aria-invalid={isWrong || undefined} onChange={(event) => { setIsWrong(false); setName(event.target.value); }} />
      </label>
      {isWrong && <p role="alert" className="text-xs text-destructive">Give the folder a name.</p>}
      <div className="flex gap-1">
        <button type="submit" className={BUTTON}>Save</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

/** What is open at one row. The same bot can stand under "Pinned" and in its folder. */
type Open = { readonly row: string; readonly what: 'menu' | 'review' | 'rename' | 'icon' } | null;

function FoundList({ found, onGo }: { found: readonly Found[]; onGo: (target: BotsTarget) => void }) {
  return (
    <>
      <p role="status" className="mt-3 px-2 text-xs text-muted-foreground">{found.length === 0 ? 'Nothing matches.' : `${found.length} found${found.length > FOUND_SHOWN ? `. The first ${FOUND_SHOWN} are here. Type more words.` : ''}`}</p>
      <ul aria-label="Found" className="mt-1">
        {found.slice(0, FOUND_SHOWN).map(({ key, title, about, target }) => (
          <li key={key}>
            <button type="button" data-bot-row className="list-row flex w-full min-w-0 flex-col items-start rounded-md px-2 py-1 text-left max-md:min-h-11" onClick={() => onGo(target)}>
              <span className="w-full truncate text-sm text-foreground">{title}</span>
              <span className="w-full truncate text-xs text-muted-foreground">{about}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function BotList({ sources, onGo }: { sources: Sources; onGo: (target: BotsTarget) => void }) {
  const address = useBotsAddress();
  const isPhone = isPhonePage();
  const { layout, change, error } = useBotLayout();
  const [words, setWords] = useState('');
  const [open, setOpen] = useState<Open>(null);
  const [isAdding, setIsAdding] = useState<'menu' | 'folder' | null>(null);
  const [drag, setDrag] = useState<{ key: ManagedBotPlaceKey; isPin: boolean } | null>(null);
  const [over, setOver] = useState<{ row: string; where: Where } | null>(null);
  const [said, setSaid] = useState('');
  const addRef = useRef<HTMLButtonElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const isSearching = words.trim() !== '';
  // Each piece of work is read from its own records, so only when somebody looks for one.
  const work = useQuery({ queryKey: [...MANAGED_BOT_WORK_QUERY_KEY, 'all'], queryFn: async () => (await read<{ work: ManagedBotWorkProgress[] }>('/api/managed-bots/work')).work, enabled: isSearching, staleTime: 10_000, retry: false, networkMode: 'always' });

  const { directory, authority, items, chats, rooms } = sources;
  const mayManage = directory.data?.mayManage === true;
  const ids = new Set(directory.data?.bots.map(({ id }) => id));
  const decisions = decisionsOf(authority.data?.waiting ?? [], items.data ?? []).filter(({ botId }) => ids.has(botId));
  const things = thingsOf(sources, decisions, address);
  const known = [...things.keys()];
  const folders = new Map(layout.folders.map((folder) => [folder.id, folder]));
  const pins = layout.pins.filter((key) => things.has(key) || folders.has(folderOf(key) ?? ''));
  const nameOf = (key: ManagedBotPlaceKey): string => folders.get(folderOf(key) ?? '')?.name ?? things.get(key)?.name ?? '';
  const decisionsAt = (key: ManagedBotPlaceKey): BotDecision[] => {
    const folder = folderOf(key);
    const bots = (folder === null ? [key] : shownIn(layout, known, folder).map((place) => place.key)).map((entry) => things.get(entry)?.botId);
    return decisions.filter(({ botId }) => bots.includes(botId));
  };

  const apply = (changed: LayoutChange, words_: string, row: string | null) => {
    change?.(changed);
    setSaid(words_);
    setOpen(null);
    if (row !== null) focusRow(row);
  };
  const rowOf = (key: ManagedBotPlaceKey, isPin: boolean): string => `${isPin ? 'pin' : 'all'}/${key}`;

  const step = (key: ManagedBotPlaceKey, isPin: boolean, by: -1 | 1) => {
    const shown = isPin ? pins : shownIn(layout, known, layout.places.find((place) => place.key === key)?.folder ?? null).map((place) => place.key);
    const at = shown.indexOf(key) + by;
    if (!change || at < 0 || at >= shown.length) return setSaid(`${nameOf(key)} is ${by === -1 ? 'first' : 'last'} already.`);
    apply(isPin ? movePinBy(pins, key, by) : moveBy(known, key, by), `${nameOf(key)} is number ${at + 1} of ${shown.length} now.`, rowOf(key, isPin));
  };

  function whereOf(event: DragEvent<HTMLElement>, key: ManagedBotPlaceKey, isPin: boolean): Where {
    const box = event.currentTarget.getBoundingClientRect();
    const at = (event.clientY - box.top) / (box.height || 1);
    if (!isPin && folderOf(key) !== null && drag !== null && folderOf(drag.key) === null && at > 0.25 && at < 0.75) return 'into';
    return at < 0.5 ? 'before' : 'after';
  }
  function drop(key: ManagedBotPlaceKey, isPin: boolean, where: Where) {
    const moved = drag?.key;
    setDrag(null);
    setOver(null);
    if (moved === undefined || moved === key) return;
    if (where === 'into') return apply(putInto(known, moved, folderOf(key)), `${nameOf(moved)} is in ${nameOf(key)} now.`, null);
    if (isPin) return apply(pinBeside(moved, key, where), `${nameOf(moved)} is pinned ${where} ${nameOf(key)}.`, null);
    apply(putBeside(known, moved, key, where), `${nameOf(moved)} is ${where} ${nameOf(key)} now.`, null);
  }

  const menuOf = (key: ManagedBotPlaceKey, isPin: boolean): ReactNode => {
    const row = rowOf(key, isPin);
    const folder = folderOf(key);
    const thing = things.get(key);
    const name = nameOf(key);
    const inside = layout.places.find((place) => place.key === key)?.folder ?? null;
    const close = () => setOpen(null);
    const isPinned = layout.pins.includes(key);
    const copy = (target: BotsTarget) => void writeClipboard(window.location.origin + botsPath(target)).then((done) => setSaid(done ? `The link to ${name} is copied.` : 'The browser did not let Overdeck copy the link.'));
    return (
      <RowMenu name={`Actions for ${name}`} anchor={menuAnchor} onClose={close}>
        {change && (
          <>
            <MenuItemButton onClick={() => apply(isPinned ? unpin(key) : pin(key), isPinned ? `${name} is not pinned any more.` : `${name} is pinned.`, rowOf(key, false))}>{isPinned ? 'Unpin' : 'Pin'}</MenuItemButton>
            <MenuItemButton onClick={() => step(key, isPin, -1)}>Move up</MenuItemButton>
            <MenuItemButton onClick={() => step(key, isPin, 1)}>Move down</MenuItemButton>
            {folder === null && [...folders.values()].filter(({ id }) => id !== inside).map(({ id, name: to }) => <MenuItemButton key={id} onClick={() => apply(putInto(known, key, id), `${name} is in ${to} now.`, folders.get(id)?.isFolded ? rowOf(folderKey(id), false) : rowOf(key, false))}>Move to {to}</MenuItemButton>)}
            {inside !== null && <MenuItemButton onClick={() => apply(putInto(known, key, null), `${name} is in no folder now.`, rowOf(key, false))}>Take out of {folders.get(inside)?.name}</MenuItemButton>}
            <MenuItemButton onClick={() => setOpen({ row, what: 'icon' })}>Change the icon</MenuItemButton>
          </>
        )}
        {thing && <MenuItemButton onClick={() => { close(); copy(thing.target); }}>Copy the link</MenuItemButton>}
        {folder !== null && (
          <>
            <MenuItemButton onClick={() => setOpen({ row, what: 'rename' })}>Rename the folder</MenuItemButton>
            <MenuSeparator />
            <MenuItemButton destructive onClick={() => apply(deleteFolder(folder), `The folder ${name} is gone. Its bots, rooms and chats stay.`, 'none')}>Delete the folder</MenuItemButton>
          </>
        )}
      </RowMenu>
    );
  };

  const rowFor = (place: ManagedBotPlace, isPin: boolean): ReactNode => {
    const { key } = place;
    const row = rowOf(key, isPin);
    const folder = folders.get(folderOf(key) ?? '');
    const thing = things.get(key);
    if (!folder && !thing) return null;
    const name = nameOf(key);
    const waiting = decisionsAt(key);
    const icon = folder ? folder.icon : layout.places.find((entry) => entry.key === key)?.icon ?? null;
    const inside = folder && !isPin ? shownIn(layout, known, folder.id) : [];
    const isFolded = folder ? isPin || folder.isFolded : false;
    const hasUnread = folder ? isFolded && inside.some((entry) => things.get(entry.key)?.unread) : thing?.unread === true;
    const Chevron = isFolded ? ChevronRight : ChevronDown;
    const is = (what: NonNullable<Open>['what']) => open?.row === row && open.what === what;
    const count = `${waiting.length} ${waiting.length === 1 ? 'request needs' : 'requests need'} you in ${name}`;
    const openRow = () => {
      if (thing) return onGo(thing.target);
      if (!folder) return;
      // A pinned folder leads to the folder itself.
      if (isPin) return folder.isFolded && change ? apply(foldFolder(folder.id, false), `${name} is open.`, rowOf(key, false)) : focusRow(rowOf(key, false));
      change?.(foldFolder(folder.id, !folder.isFolded));
    };
    return (
      <li key={key}>
        <div
          data-testid="bot-place"
          className={`list-row group flex items-center rounded-md ${thing?.isCurrent ? 'selected-fill' : ''} ${over?.row === row ? DROP[over.where] : ''}`}
          draggable={change !== null}
          onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', name); setDrag({ key, isPin }); }}
          onDragOver={(event) => { if (!drag) return; event.preventDefault(); const where = whereOf(event, key, isPin); if (over?.row !== row || over.where !== where) setOver({ row, where }); }}
          onDrop={(event) => { event.preventDefault(); drop(key, isPin, whereOf(event, key, isPin)); }}
          onDragEnd={() => { setDrag(null); setOver(null); }}
          onContextMenu={(event) => { event.preventDefault(); setMenuAnchor(event.currentTarget.querySelector<HTMLButtonElement>('[data-bot-more]')); setOpen({ row, what: 'menu' }); }}
        >
          <button
            type="button"
            data-bot-row={row}
            aria-current={thing?.isCurrent ? 'page' : undefined}
            aria-expanded={folder && !isPin ? !folder.isFolded : undefined}
            aria-keyshortcuts={change ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
            className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:min-h-11"
            onClick={openRow}
            onKeyDown={(event) => {
              if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
              event.preventDefault();
              step(key, isPin, event.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            {folder && !isPin && <Chevron aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            {(icon !== null || thing) && <span className="shrink-0 text-muted-foreground">{icon === null ? thing?.icon : <BotIcon icon={icon} />}</span>}
            <span className={`min-w-0 truncate ${hasUnread ? 'font-medium' : ''}`}>{name}</span>
            {hasUnread && <UnreadMark inside={folder !== undefined} />}
            {thing?.note && <span className="shrink-0 text-xs text-muted-foreground">{thing.note}</span>}
          </button>
          {waiting.length > 0 && (
            <button type="button" data-testid="bot-place-count" aria-label={count} aria-expanded={is('review')} className="flex min-h-8 shrink-0 items-center justify-center rounded-md px-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:min-h-11 max-md:min-w-11" onClick={() => setOpen(is('review') ? null : { row, what: 'review' })}>
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-md border px-1.5 text-xs font-medium tabular-nums badge-bg-warning badge-border-warning text-warning-foreground">{waiting.length}</span>
            </button>
          )}
          <button type="button" data-bot-more aria-label={`Actions for ${name}`} aria-haspopup="menu" aria-expanded={is('menu')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:h-11 max-md:w-11" onClick={(event) => { setMenuAnchor(event.currentTarget); setOpen({ row, what: 'menu' }); }}>
            <Ellipsis aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
        {is('menu') && menuOf(key, isPin)}
        {is('rename') && folder && <FolderNameForm label={`Rename ${name}`} start={folder.name} onClose={() => { setOpen(null); focusRow(row); }} onSave={(to) => apply(renameFolder(folder.id, to), `The folder is called ${to} now.`, row)} />}
        {is('icon') && <IconForm name={name} icon={icon} onClose={() => { setOpen(null); focusRow(row); }} onSave={(to) => apply(setIcon(known, key, to), `${name} has another icon now.`, row)} />}
        {is('review') && waiting.length > 0 && (
          <ul aria-label={`Needs you in ${name}`} className="my-1 ml-4 border-l-2 border-border pl-2">
            {waiting.map(({ id, botId, text, target }) => (
              <li key={id}>
                <button type="button" className="list-row w-full break-words rounded-md px-2 py-1 text-left text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary max-md:min-h-11" onClick={() => onGo(target)}>
                  {text}{folder && <span className="block text-xs text-muted-foreground">{nameOf(`bot:${botId}`)}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {folder && !isPin && !folder.isFolded && (inside.length === 0
          ? <p className="ml-6 px-2 py-1 text-xs text-muted-foreground">Empty. Drag a bot here, or use “Move to” in its menu.</p>
          : <ul aria-label={name} className="ml-4">{inside.map((entry) => rowFor(entry, false))}</ul>)}
      </li>
    );
  };

  const add = (label: string, target: BotsTarget) => <MenuItemButton onClick={() => { setIsAdding(null); onGo(target); }}>{label}</MenuItemButton>;
  const all = shownIn(layout, known, null);
  const refused = sources.refusal !== null;
  const problem = directory.error ?? chats.error ?? items.error ?? authority.error ?? rooms.error;
  const away = rooms.data?.unreachable ?? [];
  const found = isSearching ? find(words, { directory: directory.data, items: items.data ?? [], chats: chats.data ?? [], rooms: rooms.data?.rooms ?? [], work: work.data ?? [], isOperator: mayManage }) : [];

  return (
    <nav aria-label="Bots, rooms and folders" data-testid="bots-navigation" onKeyDown={moveFocus} className="h-full min-h-0 overflow-y-auto bg-nav p-3">
      <div className="flex items-center gap-2">
        <h2 data-bots-top tabIndex={-1} className="min-w-0 flex-1 text-sm font-medium text-foreground">
          {isPhone ? <span className="px-2">Your bots</span> : <button type="button" className={`rounded-md px-2 py-1 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${touchable}`} onClick={() => onGo({})}>All bots</button>}
        </h2>
        <button ref={addRef} type="button" className={`${BUTTON} !px-2`} aria-label="Add" aria-haspopup="menu" aria-expanded={isAdding === 'menu'} onClick={(event) => { setMenuAnchor(event.currentTarget); setIsAdding('menu'); }}><Plus aria-hidden="true" className="h-4 w-4" /></button>
      </div>
      {isAdding === 'menu' && (
        <RowMenu name="Add" anchor={menuAnchor} onClose={() => setIsAdding(null)}>
          {mayManage && add('Create a bot', { view: 'create' })}
          {mayManage && add('Start from a ready-made job', { view: 'library' })}
          {mayManage && add('Take over a bot', { view: 'import' })}
          {add('Connect a bot', { view: 'connect' })}
          {rooms.data?.mayCreate && add('New room', { view: 'new-room' })}
          {change && <MenuItemButton onClick={() => setIsAdding('folder')}>New folder</MenuItemButton>}
        </RowMenu>
      )}
      {isAdding === 'folder' && (
        <FolderNameForm label="New folder" start="" onClose={() => { setIsAdding(null); addRef.current?.focus(); }} onSave={(name) => {
          const id = crypto.randomUUID();
          setIsAdding(null);
          apply(addFolder(id, name), `The folder ${name} is there now.`, rowOf(folderKey(id), false));
        }} />
      )}
      {!refused && <input type="search" aria-label="Search bots and jobs" placeholder="Search bots and jobs" className={`${formStyles.input} ${touchable} mt-2`} value={words} onChange={(event) => setWords(event.target.value)} />}
      {error && <p role="alert" className="mt-2 px-2 text-xs text-destructive">{error}</p>}
      {problem && !refused && <p role="status" className="mt-2 px-2 text-xs text-destructive">{directory.data ? 'This list may be old.' : 'Could not load your bots.'} {problem.message}</p>}
      {directory.isPending && !refused && <p className="mt-3 px-2 text-sm text-muted-foreground">Loading your bots…</p>}
      {isSearching && !refused && (
        <>
          <FoundList found={found} onGo={onGo} />
          {work.isFetching && !work.data && <p className="px-2 text-xs text-muted-foreground">Looking through the work…</p>}
        </>
      )}
      {!isSearching && !refused && (
        <>
          {pins.length > 0 && (
            <>
              <h3 className="mt-3 px-2 text-xs font-medium text-muted-foreground">Pinned</h3>
              <ul aria-label="Pinned">{pins.map((key) => rowFor({ key, folder: null, icon: null }, true))}</ul>
              <h3 className="mt-3 px-2 text-xs font-medium text-muted-foreground">All</h3>
            </>
          )}
          {all.length > 0 && <ul aria-label="All" className={pins.length > 0 ? '' : 'mt-3'}>{all.map((place) => rowFor(place, false))}</ul>}
          {directory.data && all.length === 0 && <p className="mt-3 px-2 text-sm text-muted-foreground">No bots yet. Create or connect one with the plus sign.</p>}
          {isPhone && directory.data && <MoreOfBots waiting={decisions.length} onGo={onGo} />}
          {away.length > 0 && <p className="mt-3 break-words px-2 text-xs text-muted-foreground">Cannot be reached now, so its rooms are missing: {away.map(plain).join(', ')}.</p>}
        </>
      )}
      <p role="status" data-testid="bots-navigation-said" className="sr-only">{said}</p>
    </nav>
  );
}

/** What is about all bots. On a wide screen the page "All bots" holds it. */
function MoreOfBots({ waiting, onGo }: { waiting: number; onGo: (target: BotsTarget) => void }) {
  const rows: readonly (readonly [name: string, about: string, target: BotsTarget])[] = [
    ['Approvals', waiting === 0 ? 'Nothing waits for you' : 'Steps that wait for your yes, and who may ask', { view: 'approvals' }],
    ['Items', 'What the bots promised to do', { view: 'items' }],
    ['Send work', 'An issue or a pull request', { send: '' }],
    ['Automations', 'What gives them work by itself', { view: 'rules' }],
    ['Accounts', 'Where people ask them from', { view: 'accounts' }],
    ['Manage and connect', 'The profile of each bot, and bots of other tools', { view: 'manage' }],
  ];
  return (
    <>
      <h3 className="mt-3 px-2 text-xs font-medium text-muted-foreground">All of them</h3>
      <ul aria-label="All of them">
        {rows.map(([name, about, target]) => (
          <li key={name}>
            <button type="button" data-bot-row={name} className="list-row w-full rounded-md px-2 py-1 text-left text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary min-h-11" onClick={() => onGo(target)}>
              {name}<span className="block text-xs text-muted-foreground">{about}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** In place of a page whose bot is not there, or not for this person any more. It never shows another bot instead. */
function Missing({ title, children }: { title: string; children: ReactNode }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);
  return (
    <main data-testid="bots-missing" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <h1 ref={headingRef} tabIndex={-1} className="text-xl font-medium text-foreground">{title}</h1>
      {children}
    </main>
  );
}

/** `children` is the page the address names. */
export function NavigationManagedBotSurfaces({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const address = useBotsAddress();
  const sources = useSources();
  const { directory, refusal, rooms } = sources;
  const [isWide, setIsWide] = useState(true);
  const [isListOpen, setIsListOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const onPageScroll = useKeptScroll(pageRef);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => setIsWide(root.clientWidth === 0 || root.clientWidth >= BOTH_MIN_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const refused = refusal !== null;
  useEffect(() => { if (refused) forgetAll(queryClient, MANAGED_BOTS_QUERY_KEY); }, [refused, queryClient]);
  useEffect(() => { if (!refused) forgetLost(queryClient, { directory: directory.data, rooms: rooms.data }); }, [refused, directory.data, rooms.data, queryClient]);

  const go = (target: BotsTarget) => {
    setIsListOpen(false);
    goToBots(target);
    // Without room for both, the row that was pressed is hidden. The page takes the keyboard, or the button that leads back.
    requestAnimationFrame(() => { if (document.activeElement === null || document.activeElement === document.body) listButton.current?.focus(); });
  };

  const bot = directory.data?.bots.find(({ id, kind }) => id === address.bot && kind === 'managed');
  const isElsewhere = bot?.kind === 'managed' && address.view !== 'rooms' && address.host !== null && address.host !== bot.hostId;
  // A bot that was made a moment ago is in the next list. After one whole read without it the notice stays, also while the list is read again.
  const absent = address.bot !== null && directory.data !== undefined && (!bot || isElsewhere) ? `${address.host ?? ''}/${address.bot}` : null;
  const [settled, setSettled] = useState<string | null>(null);
  const isMissing = absent !== null && (absent === settled || !directory.isFetching);
  const nowSettled = isMissing ? absent : null;
  if (nowSettled !== settled) setSettled(nowSettled);
  const isPhone = isPhonePage();
  const isListShown = isPhone ? Object.values(address).every((value) => value === null) : isWide || isListOpen;
  const page = refused
    ? <Missing title="You cannot see the bots here"><p role="alert" className="mt-2 text-sm text-foreground">{refusal}</p><p className="mt-2 text-sm text-foreground">What this browser had read about them is gone from it.</p><button type="button" className={`${BUTTON} mt-3`} onClick={() => void directory.refetch()}>Try again</button></Missing>
    : isMissing
      ? <Missing key={address.bot} title="This bot is not here"><p className="mt-2 text-sm text-foreground">There is no such bot on this Overdeck, or you may not see it any more.</p><button type="button" className={`${BUTTON} mt-3`} onClick={() => go({})}>Show your bots</button></Missing>
      : children;

  return (
    <div ref={rootRef} data-testid="bots-surfaces" className="flex h-full min-h-0 w-full">
      <div className={isListShown ? `min-h-0 shrink-0 border-border ${isWide && !isPhone ? 'w-60 border-r' : 'flex w-full flex-col'}` : 'hidden'}>
        {!isWide && !isPhone && <button type="button" className={`${BUTTON} m-3 self-start`} onClick={() => { setIsListOpen(false); requestAnimationFrame(() => listButton.current?.focus()); }}>Back to the page</button>}
        <div className="h-full min-h-0 flex-1"><BotList sources={sources} onGo={go} /></div>
      </div>
      <div className={`min-h-0 min-w-0 flex-1 flex-col ${(isPhone ? !isListShown : isWide || !isListOpen) ? 'flex' : 'hidden'}`}>
        {!isWide && !isPhone && <div className="shrink-0 border-b border-border px-3 py-2"><button ref={listButton} type="button" className={BUTTON} onClick={() => setIsListOpen(true)}>Bots, rooms and folders</button></div>}
        <div ref={pageRef} data-testid="bots-page-scroll" onScroll={onPageScroll} className="min-h-0 flex-1 overflow-y-auto">{page}</div>
      </div>
    </div>
  );
}
