/**
 * PAN-8189 WI-3: the skills and connected tools of a managed bot. The operator allows one operation of one account at a time.
 * An account that has another sign-in, or is gone, opens the same choice again ("Reconnect"). A credential is never asked for
 * or shown here: it stays where the server is set up. What a vendor says about its tools is shown as text.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotAbilities, ManagedBotOperationOffer, ManagedBotToolGrant } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { ManagedBotChatError } from './managedBotChatsApi';
import { allowTool, loadOffers, takeToolAway } from './managedBotMemoryApi';
import { Actions, EditOnBotsPage, type EditorActions, nextRow, rowProps, Section } from './memory-section';

const WHERE_THE_KEY_IS = 'Overdeck uses the sign-in that is set up for the server: in the secrets file of the project, or under Skills → Skill packs. Renew it there. It is never shown here.';

export function ToolChoice({ botId, abilities, again, app, busy, onAllow, onClose }: {
  botId: string;
  abilities: ManagedBotAbilities;
  /** The tool that lost its account. */
  again: ManagedBotToolGrant | null;
  /** Only the tools of this connection (PAN-8197). */
  app?: { id: string; title: string };
  busy: boolean;
  onAllow: (account: string, offer: ManagedBotOperationOffer, asks: boolean) => void;
  onClose: () => void;
}) {
  const accounts = app ? abilities.accounts.filter((account) => account.app === app.id) : again ? abilities.accounts.filter(({ vendor, projectKey }) => vendor === again.vendor && projectKey === again.projectKey) : abilities.accounts;
  const [chosen, setChosen] = useState('');
  const [search, setSearch] = useState(again?.operation ?? '');
  // With one account there is nothing to choose.
  const account = accounts.find(({ id }) => id === chosen)?.id ?? (accounts.length === 1 ? accounts[0]!.id : '');
  const offers = useQuery({
    // Not under `memoryKey`: a change must not wait for the server of a vendor.
    queryKey: ['managed-bot-offers', botId, account],
    queryFn: async () => {
      const answer = await loadOffers(botId, account);
      if (!answer.ok) throw new ManagedBotChatError(answer.failure.error, answer.failure.code);
      return answer.value;
    },
    enabled: account !== '', staleTime: Infinity, gcTime: 0, retry: false, networkMode: 'always',
  });
  const allowed = (operation: string): boolean => abilities.tools.some((tool) => tool.account === account && tool.operation === operation);
  const shown = (offers.data ?? []).filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(search.trim().toLowerCase()));
  const title = again ? `Reconnect ${again.operation} of ${again.vendor}` : app ? `Allow a tool of ${app.title}` : 'Allow a tool';
  return (
    <div role="group" aria-label={title} className="mt-3 space-y-3 rounded-lg border border-border p-4" onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <p className="text-sm text-foreground">{again ? `The account of ${again.vendor} in ${again.projectKey} was removed or has another sign-in now, so what you allowed before does not count for it. ` : ''}{app ? 'The bot can use only what you allow here. What changes something waits for you each time.' : WHERE_THE_KEY_IS}</p>
      {accounts.length === 0 && <p role="alert" className="text-sm text-destructive">{app ? 'Its tools cannot be used now. Sign in again first.' : again ? `${again.projectKey} has no server ${again.vendor} the bot could use now. Set it up again, then reload this page.` : 'No project of this bot has a server with a web address. Connect an account under Accounts and apps, add a server under mcp_servers in projects.yaml, or turn on a skill pack that has one.'}</p>}
      {accounts.length > 0 && (
        <label className="block text-sm text-foreground">Account
          <select autoFocus className={`${formStyles.select} ${touchable} mt-1`} value={account} onChange={(event) => setChosen(event.target.value)}>
            {accounts.length > 1 && <option value="">Choose an account</option>}
            {accounts.map(({ id, vendor, projectKey, host }) => <option key={id} value={id}>{vendor} in {projectKey}, at {host}</option>)}
          </select>
        </label>
      )}
      {/* Above the list, so that they do not move under a click when the list arrives. */}
      <Actions busy={busy} actions={[
        { label: 'Close', name: `Close: ${title}`, run: onClose },
        ...(account === '' ? [] : [{ label: 'Load again', name: 'Load the tools again', run: () => void offers.refetch() }]),
      ]} />
      {account !== '' && offers.isFetching && <p className="text-sm text-muted-foreground">Asking the server for its tools…</p>}
      {offers.isError && !offers.isFetching && <p role="alert" className="text-sm text-destructive">{offers.error.message}</p>}
      {offers.data && !offers.isFetching && (
        <>
          <input type="search" aria-label="Search the tools of this account" placeholder="Search the tools of this account" className={`${formStyles.input} ${touchable}`} value={search} onChange={(event) => setSearch(event.target.value)} />
          {shown.length === 0 && <p className="text-sm text-muted-foreground">This account has no such tool.</p>}
          <ul aria-label="Tools of this account" className="max-h-96 divide-y divide-border overflow-auto rounded-md border border-border">
            {shown.map((offer) => (
              <li key={offer.name} className="px-3 py-2">
                <p className="break-words font-mono text-xs text-foreground">{plain(offer.name)}</p>
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">{plain(offer.description)}</p>
                <p className="text-xs text-muted-foreground">{offer.readOnly ? 'The server says that it changes nothing.' : offer.staysPrivate ? 'It writes something that only you can see.' : 'It can change something, so the bot asks you each time.'}</p>
                {allowed(offer.name) ? <p className="mt-1 text-sm text-foreground">Allowed</p> : (
                  <Actions busy={busy} actions={[
                    ...(offer.readOnly || offer.staysPrivate ? [{ label: 'Allow', name: `Allow ${offer.name}`, run: () => onAllow(account, offer, false) }] : []),
                    { label: 'Allow, ask me each time', name: `Allow, ask me each time: ${offer.name}`, run: () => onAllow(account, offer, true) },
                  ]} />
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function BotAbilities({ botId, botName, abilities, matches, editor }: { botId: string; botName: string; abilities: ManagedBotAbilities; matches: (...texts: string[]) => boolean; editor: EditorActions }) {
  const confirm = useConfirm();
  const { busy, run, open, isOpen, close, leave, toApps } = editor;
  const hostOf = (tool: ManagedBotToolGrant): string | undefined => abilities.accounts.find(({ id }) => id === tool.account)?.host;
  const skills = abilities.skills.filter(({ name, description }) => matches(name, description));
  const tools = abilities.tools.filter(({ operation, vendor, projectKey, description }) => matches(operation, vendor, projectKey, description));

  const allow = (again: ManagedBotToolGrant | null) => (account: string, offer: ManagedBotOperationOffer, asks: boolean) => void run<ManagedBotToolGrant>(async () => {
    const answer = await allowTool(botId, { account, operation: offer.name, definition: offer.definition, asks });
    // The old one covers an account that is not there any more.
    if (!answer.ok || again?.operation !== offer.name) return answer;
    const taken = await takeToolAway(again.id);
    return taken.ok ? answer : taken;
  }, `${botName} may use ${plain(offer.name)} now.`, { closes: [again ? `tool-${again.id}` : 'tool-new'], focus: ({ id }) => ({ section: 'Connected tools', row: id }) });

  async function takeAway(tool: ManagedBotToolGrant) {
    const yes = await confirm({
      title: `Take ${tool.operation} away?`,
      message: `${botName} cannot use ${tool.operation} of ${tool.vendor} in ${tool.projectKey} any more, also not in a chat that is open now. What it did before is not undone.`,
      confirmLabel: 'Take away',
      variant: 'destructive',
    });
    if (yes) await run(() => takeToolAway(tool.id), `${botName} cannot use ${tool.operation} any more.`, { closes: [`tool-${tool.id}`], focus: { section: 'Connected tools', row: nextRow(tool.id) } });
  }

  return (
    <>
      <Section title="Skills" hint={<EditOnBotsPage onLeave={leave} />} empty={abilities.skills.length === 0 ? 'This bot has no skills.' : null} count={skills.length}>
        {skills.map(({ name, description, blocked }) => (
          <li key={name} className="px-4 py-3">
            <p className="break-words text-sm font-medium text-foreground">{name}</p>
            {description !== '' && <p className="break-words text-sm text-foreground">{plain(description)}</p>}
            {blocked && <p className="text-sm text-destructive">{blocked}</p>}
          </li>
        ))}
      </Section>
      <Section
        title="Connected tools" hint="What the bot can do with an account. It never gets the sign-in of the account." empty={abilities.tools.length === 0 ? 'This bot has no connected tools.' : null} count={tools.length}
        after={abilities.mayGrant && (
          <>
            <Actions busy={busy} actions={[{ label: 'Allow a tool', name: 'Allow a tool', run: () => open({ id: 'tool-new' }) }, { label: 'Accounts and apps', name: `Accounts and apps of ${botName}`, run: toApps }]} />
            {isOpen('tool-new') && <ToolChoice botId={botId} abilities={abilities} again={null} busy={busy} onAllow={allow(null)} onClose={close} />}
            {abilities.problems.length > 0 && (
              <details className="mt-3 text-sm">
                <summary className="cursor-pointer text-foreground">Servers a bot cannot use ({abilities.problems.length})</summary>
                <ul aria-label="Servers a bot cannot use" className="mt-1 space-y-1 text-muted-foreground">{abilities.problems.map((problem) => <li key={problem} className="break-words">{plain(problem)}</li>)}</ul>
              </details>
            )}
          </>
        )}
      >
        {tools.map((tool) => (
          <li key={tool.id} data-testid="managed-bot-tool" {...rowProps(tool.id)}>
            <p className="break-words text-sm text-foreground"><span className="font-medium">{plain(tool.operation)}</span> of {tool.vendor}, in {tool.projectKey}{hostOf(tool) && `, at ${hostOf(tool)}`}</p>
            <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm text-foreground">{plain(tool.description)}</p>
            <p className="text-xs text-muted-foreground">{tool.asks ? 'The bot asks you each time.' : 'The bot may use it without asking.'}</p>
            {tool.blocked && <p className="text-sm text-destructive">{tool.blocked}</p>}
            {abilities.mayGrant && (
              <Actions busy={busy} actions={[
                ...(tool.blocked ? [{ label: 'Reconnect', name: `Reconnect ${tool.operation}`, run: () => open({ id: `tool-${tool.id}` }), primary: true }] : []),
                { label: 'Take away', name: `Take away ${tool.operation}`, run: () => void takeAway(tool) },
              ]} />
            )}
            {isOpen(`tool-${tool.id}`) && <ToolChoice botId={botId} abilities={abilities} again={tool} busy={busy} onAllow={allow(tool)} onClose={close} />}
          </li>
        ))}
      </Section>
    </>
  );
}
