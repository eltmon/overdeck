/**
 * Who alone writes at a vendor (PAN-8213), below the tags on `/agents?view=capabilities`: the changes that wait because their
 * owner cannot work, which bot owns which account, and the ways to choose, change and end that.
 *
 * Only the operator gets it from the server, and the server decides every change again. It sends the name and the address of a
 * connected server, never its key. Nothing here allows a step of a bot: that is on the Bots page.
 *
 * The mockup is docs/design/pan-8213-vendor-owner-mockup.html.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { VendorConnection, VendorOwnership, VendorOwnerParty, VendorOwnersResponse, VendorWriteBlock, VendorWriteRequest } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { useConfirm } from '../../DialogProvider';
import { AppLink } from '../../analytics/AppLink';
import { IssueAnchor } from '../../issue-link/IssueAnchor';
import Button from '../../primitives/Button';
import { SettingsPath } from '../../settings-path/SettingsPath';
import { call, change, POLITE, TagsError, TARGETS_KEY } from './tags-data';

const VENDORS = '/vendors';
const TALL = 'max-sm:min-h-11';
const FIELD = 'min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';
const LABEL = 'grid min-w-0 gap-0.5 text-muted-foreground [overflow-wrap:anywhere]';
const LINK = 'text-primary underline-offset-2 hover:underline';
const BLOCKED: Record<VendorWriteBlock, string> = { paused: 'is paused', archived: 'is archived', gone: 'does not exist any more', 'other-project': 'does not work on this project' };

function useVendorChange(onDone: (text: string) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: async ({ path, body, said }: { path: string; body: object; said: string }) => {
      await change('POST', `${VENDORS}${path}`, body);
      return said;
    },
    onSuccess: onDone,
    // After a refusal too: somebody may have changed it in another window. The tags of the bots change with it.
    onSettled: () => Promise.all([[VENDORS], [TARGETS_KEY]].map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
  });
}
type Change = ReturnType<typeof useVendorChange>;

const Failed = ({ of }: { of: Change }) => of.isError && <p role="alert" className="text-destructive-foreground">{of.error.message}</p>;

/** Chooses the next owner of an account. */
function ChooseBot({ name, bots, note, action, busy, onChoose, onClose }: { name: string; bots: readonly VendorOwnerParty[]; note: string; action: string; busy: boolean; onChoose: (bot: VendorOwnerParty) => void; onClose: () => void }) {
  const [id, setId] = useState(bots[0]?.id);
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);
  const bot = bots.find((one) => one.id === id) ?? bots[0];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (bot) onChoose(bot);
  };
  return (
    <form onSubmit={submit} aria-label={name} className="grid max-w-[460px] gap-2">
      <label className={LABEL}>
        New owner of the account
        <select ref={first} value={bot?.id} onChange={(event) => setId(event.target.value)} className={FIELD}>{bots.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}</select>
      </label>
      <p className="text-muted-foreground">{note}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={busy || !bot}>{action}</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Back</Button>
      </div>
    </form>
  );
}

/** Opens a form in place of its button, and gives the focus back. */
function useOpen() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const [returned, setReturned] = useState(0);
  useEffect(() => { if (returned > 0) button.current?.focus(); }, [returned]);
  return [{ open, show: () => setOpen(true), close: () => { setOpen(false); setReturned((count) => count + 1); } }, button] as const;
}

/** `now` is up to half a minute old, so a fresh limit of 24 hours must not read as 25. */
const hoursUntil = (until: string, now: Date): string => {
  const hours = Math.max(1, Math.ceil((Date.parse(until) - now.getTime() - 60_000) / 3_600_000));
  return hours === 1 ? 'within an hour' : `in ${hours} hours`;
};

function WaitingChange({ request, bots, onDone }: { request: VendorWriteRequest; bots: readonly VendorOwnerParty[]; onDone: (text: string) => void }) {
  const { id, revision, owner, ownerRevision, label, account, requester, issueId, intent, blocked, waiting, begun, until } = request;
  const now = useNow(30_000);
  const confirm = useConfirm();
  const [choosing, choosingButton] = useOpen();
  const decide = useVendorChange(onDone);
  const others = bots.filter((bot) => bot.id !== owner.id);
  const send = (choice: string, said: string, more: object = {}) => decide.mutate({ path: `/requests/${id}/decide`, body: { revision, choice, ...more }, said }, { onSuccess: choosing.close });
  const askToCancel = async () => {
    if (await confirm({
      title: 'Cancel this change?', message: `${requester} hears that it was canceled.${begun ? ` ${owner.name} had begun, so a part of it may be done already.` : ' Nothing was changed.'}`,
      confirmLabel: 'Cancel the change', cancelLabel: 'Keep it', variant: 'destructive',
    })) send('cancel', 'The change is canceled.');
  };
  return (
    <li data-component="waiting-change" className="grid gap-1.5 border-t border-border py-3">
      <p className="[overflow-wrap:anywhere]">{requester === 'the command line' || requester === 'the operator' ? `T${requester.slice(1)}` : requester} asks for a change at {label}, account {account}{issueId !== null && <>, for <IssueAnchor issueId={issueId} className={LINK} /></>}. {owner.name} {BLOCKED[blocked]}.</p>
      <blockquote className="max-h-40 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-2 [overflow-wrap:anywhere]" tabIndex={0} aria-label="What they asked for">{intent}</blockquote>
      <p className="text-muted-foreground">
        {waiting ? `You said to wait. It goes on when ${owner.name} can do it, and ends ${hoursUntil(until, now)}.` : `Nobody else gets it unless you say so. Without a decision it ends ${hoursUntil(until, now)}.`}
        {begun && ` ${owner.name} had begun, so it cannot go to another bot.`}
      </p>
      {choosing.open && !begun ? (
        <ChooseBot
          name={`Another owner for the change of ${requester}`} bots={others} action="Give it the account" busy={decide.isPending} onClose={choosing.close}
          note={`It becomes the one that writes at ${label}, account ${account}, for everybody, and gets this change. What you allowed ${owner.name} is void.`}
          onChoose={(bot) => send('reassign', `${bot.name} has the account and the change.`, { owner: bot.id, ownerRevision })}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {!waiting && <Button variant="ghost" className={TALL} disabled={decide.isPending} onClick={() => send('wait', `The change waits for ${owner.name}.`)}>Wait for {owner.name}</Button>}
          {!begun && others.length > 0 && <Button ref={choosingButton} variant="ghost" className={TALL} disabled={decide.isPending} onClick={choosing.show}>Choose another owner</Button>}
          <Button variant="ghost" className={TALL} disabled={decide.isPending} onClick={() => void askToCancel()}>Cancel the change</Button>
        </div>
      )}
      <Failed of={decide} />
    </li>
  );
}

const connectionId = ({ projectKey, name }: VendorConnection): string => `${projectKey}/${name}`;

/**
 * What each key of an account can do. A key that nobody touched counts as one that can write, or as what it was registered
 * for. `own` is the account whose keys are changed; a key of any other account is only named.
 */
function useKeys(offered: readonly VendorConnection[], own: string | null) {
  const [access, setAccess] = useState<Record<string, string>>({});
  const isFree = ({ account }: VendorConnection): boolean => account === null || account.account === own;
  const accessOf = (connection: VendorConnection): string => access[connectionId(connection)] ?? connection.account?.access ?? 'write';
  const chosen = offered.filter((connection) => isFree(connection) && accessOf(connection) !== 'other').map((connection) => ({ projectKey: connection.projectKey, name: connection.name, access: accessOf(connection) }));
  const fields = (
    <fieldset className="grid gap-2">
      <legend className="text-muted-foreground">What the keys of this account can do. Say “only read” when the vendor itself refuses every change with that key.</legend>
      {offered.map((connection) => (isFree(connection) ? (
        <label key={connectionId(connection)} className={LABEL}>
          {connection.name} in {connection.projectKey}, at {connection.host}
          <select value={accessOf(connection)} onChange={(event) => setAccess({ ...access, [connectionId(connection)]: event.target.value })} className={FIELD}>
            <option value="write">Can write</option>
            <option value="read">Can only read</option>
            <option value="other">Belongs to another account</option>
          </select>
        </label>
      ) : <p key={connectionId(connection)} className="text-muted-foreground [overflow-wrap:anywhere]">{connection.name} in {connection.projectKey} belongs to {connection.account?.account} already.</p>))}
    </fieldset>
  );
  return { chosen, fields, canWrite: chosen.some((connection) => connection.access === 'write') };
}

/** Says anew which keys an account has, for example after one was renewed at the vendor. */
function ChangeKeys({ name, offered, account, busy, onSave, onClose }: { name: string; offered: readonly VendorConnection[]; account: string; busy: boolean; onSave: (chosen: ReturnType<typeof useKeys>['chosen']) => void; onClose: () => void }) {
  const { chosen, fields, canWrite } = useKeys(offered, account);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector('select')?.focus(), []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(chosen);
  };
  return (
    <form ref={form} onSubmit={submit} aria-label={name} className="grid max-w-[460px] gap-2">
      {fields}
      {!canWrite && <p>The owner needs a connected server with a key that can write there.</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={busy || !canWrite}>Save the keys</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Back</Button>
      </div>
    </form>
  );
}

const keys = (count: number): string => (count === 0 ? 'without a key yet' : count === 1 ? 'with one key' : `with ${count} keys`);

function OwnedAccount({ ownership, bots, connections, onDone }: { ownership: VendorOwnership; bots: readonly VendorOwnerParty[]; connections: readonly VendorConnection[]; onDone: (text: string) => void }) {
  const { vendor, label, account, revision, state, owner, next, writeKeys, readKeys } = ownership;
  const confirm = useConfirm();
  const [moving, movingButton] = useOpen();
  const [keying, keyingButton] = useOpen();
  const update = useVendorChange(onDone);
  const others = bots.filter((bot) => bot.id !== owner?.id);
  const offered = connections.filter((connection) => connection.vendors.includes(vendor));
  const unknown = offered.filter((connection) => connection.account === null);
  const body = { vendor, account, revision };
  const askToEnd = async () => {
    if (await confirm({
      title: `End the rule for ${label}, account ${account}?`, message: 'From the next start on, the agents of each project get its keys for this vendor again, and may write there without asking you.',
      confirmLabel: 'End the rule', cancelLabel: 'Keep it', variant: 'destructive',
    })) update.mutate({ path: '/release', body, said: `Nobody owns ${account} at ${label} any more.` });
  };
  return (
    <li data-component="vendor-owner" className="grid gap-1.5 border-t border-border py-3">
      <h3 className="text-[13px] font-medium [overflow-wrap:anywhere]">{label} <span className="font-normal text-muted-foreground">account {account}</span></h3>
      <p className="[overflow-wrap:anywhere]">
        {state === 'draining' ? `${owner?.name ?? 'The old owner'} finishes what runs there. ${next === null ? 'Then the rule ends.' : `Then ${next.name} writes there.`}` : `${owner?.name} writes there, ${keys(writeKeys)}.`}{' '}
        {readKeys === 0 ? 'There is no key that can only read, so nobody else can look anything up there.' : 'The others read there with a key that can only read.'}
      </p>
      {unknown.length > 0 && !keying.open && <p className="[overflow-wrap:anywhere]">No account has the key of {unknown.map(({ name, projectKey }) => `${name} in ${projectKey}`).join(', ')} yet, so it counts as one that can write here. If you renewed a key, change the keys.</p>}
      {keying.open ? (
        <ChangeKeys
          name={`Change the keys of ${label}, account ${account}`} offered={offered} account={account} busy={update.isPending} onClose={keying.close}
          onSave={(chosen) => update.mutate({ path: '/assign', body: { ...body, owner: owner?.id, connections: chosen }, said: `The keys of ${account} at ${label} are changed.` }, { onSuccess: keying.close })}
        />
      ) : moving.open ? (
        <ChooseBot
          name={`Transfer ${label}, account ${account}`} bots={others} action="Transfer" busy={update.isPending} onClose={moving.close}
          note={`What you allowed ${owner?.name ?? 'the old owner'} there is void, and you allow the tools of the new owner anew on the Bots page.`}
          onChoose={(bot) => update.mutate({ path: '/transfer', body: { ...body, owner: bot.id }, said: `${bot.name} is the next one that writes at ${label}, account ${account}.` }, { onSuccess: moving.close })}
        />
      ) : state !== 'draining' && (
        <div className="flex flex-wrap gap-2">
          {others.length > 0 && <Button ref={movingButton} variant="ghost" className={TALL} aria-label={`Transfer ${label}, account ${account}`} disabled={update.isPending} onClick={moving.show}>Transfer</Button>}
          {offered.length > 0 && <Button ref={keyingButton} variant="ghost" className={TALL} aria-label={`Change the keys of ${label}, account ${account}`} disabled={update.isPending} onClick={keying.show}>Change the keys</Button>}
          <Button variant="ghost" className={TALL} aria-label={`End the rule for ${label}, account ${account}`} disabled={update.isPending} onClick={() => void askToEnd()}>End the rule</Button>
        </div>
      )}
      <Failed of={update} />
    </li>
  );
}

function AssignOwner({ bots, connections, onClose, onDone }: { bots: readonly VendorOwnerParty[]; connections: readonly VendorConnection[]; onClose: () => void; onDone: (text: string) => void }) {
  const vendors = [...new Set(connections.flatMap((connection) => connection.vendors))].sort();
  const [vendor, setVendor] = useState(vendors.find((name) => connections.some((connection) => connection.account === null && connection.vendors.includes(name))) ?? vendors[0]!);
  const [account, setAccount] = useState('');
  const [owner, setOwner] = useState(bots[0]!.id);
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);
  const assign = useVendorChange(onDone);
  const offered = connections.filter((connection) => connection.vendors.includes(vendor));
  const { chosen, fields, canWrite } = useKeys(offered, null);
  const bot = bots.find(({ id }) => id === owner) ?? bots[0]!;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    assign.mutate({ path: '/assign', body: { vendor, account: account.trim(), revision: 0, owner: bot.id, connections: chosen }, said: `${bot.name} is now the only one that writes in the account ${account.trim()}.` });
  };
  return (
    <form onSubmit={submit} aria-label="Choose an owner" className="grid max-w-[460px] gap-2 border-t border-border pt-3">
      <label className={LABEL}>
        Vendor
        <select ref={first} value={vendor} onChange={(event) => setVendor(event.target.value)} className={FIELD}>{vendors.map((name) => <option key={name}>{name}</option>)}</select>
      </label>
      <label className={LABEL}>
        Account or organization there
        <input required maxLength={100} value={account} onChange={(event) => setAccount(event.target.value)} placeholder="acme" autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} />
      </label>
      <label className={LABEL}>
        The one bot that writes there
        <select value={bot.id} onChange={(event) => setOwner(event.target.value)} className={FIELD}>{bots.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
      </label>
      {fields}
      {!canWrite && <p>The owner needs a connected server with a key that can write there.</p>}
      <p>While a vendor has an owner, Overdeck starts only workers that it can keep from the key: Claude Code, with <SettingsPath to="agent-isolation" /> on. Agents that run already keep what they have until they start again.</p>
      <Failed of={assign} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={assign.isPending || account.trim() === '' || !canWrite}>Make it the owner</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // The note in "Needs you" comes here.
  useEffect(() => {
    if (window.location.hash !== '#vendor-owners') return;
    heading.current?.scrollIntoView?.();
    heading.current?.focus();
  }, []);
  return (
    <section aria-labelledby="vendor-owners" className="mt-7 grid max-w-[760px] gap-2 text-[12px]">
      <h2 id="vendor-owners" ref={heading} tabIndex={-1} className="text-[14px] font-medium outline-none">Who writes at a vendor</h2>
      <p className="text-muted-foreground">One bot can be the only agent that changes something in a vendor account. No other agent here gets a key that can write there, and you approve each step of that bot on the <AppLink href="/bots" className={LINK}>Bots page</AppLink>.</p>
      {children}
    </section>
  );
}

export function RouteOwner() {
  const owners = useQuery({ ...POLITE, queryKey: [VENDORS], queryFn: () => call<VendorOwnersResponse>(VENDORS), refetchInterval: 15_000 });
  const [assigning, assigningButton] = useOpen();
  const [said, setSaid] = useState('');
  const say = (text: string) => {
    setSaid(text);
    toast.success(text);
  };
  const { data } = owners;
  // The button that was pressed goes away with the row it belonged to.
  useEffect(() => {
    if (said !== '' && document.activeElement === document.body) document.getElementById('vendor-owners')?.focus({ preventScroll: true });
  }, [data, said]);
  // For everybody but the operator it is not there.
  if (owners.error instanceof TagsError && (owners.error.status === 401 || owners.error.status === 403)) return null;
  const again = <Button variant="ghost" className={TALL} onClick={() => void owners.refetch()}>Try again</Button>;
  if (data === undefined) return <Shell>{owners.isFetched ? <p role="alert">The owners could not be loaded. {again}</p> : <p className="text-muted-foreground">Loading…</p>}</Shell>;
  const { ownerships, connections, bots, requests } = data;
  return (
    <Shell>
      <p role="status" className="empty:hidden">{said}</p>
      {owners.isError && <p role="alert">The owners could not be loaded again. This is how they were before. {again}</p>}
      {requests.length > 0 && (
        <>
          <h3 className="text-[13px] font-medium">Changes that wait</h3>
          <ul aria-label="Changes that wait">{requests.map((request) => <WaitingChange key={request.id} request={request} bots={bots} onDone={say} />)}</ul>
        </>
      )}
      {ownerships.length === 0 ? <p className="text-muted-foreground">No vendor has an owner, so the agents of each project get its keys.</p> : (
        <ul aria-label="Owners">{ownerships.map((ownership) => <OwnedAccount key={`${ownership.vendor}/${ownership.account}`} ownership={ownership} bots={bots} connections={connections} onDone={say} />)}</ul>
      )}
      {assigning.open && bots.length > 0 && connections.length > 0
        ? <AssignOwner bots={bots} connections={connections} onClose={assigning.close} onDone={(text) => { assigning.close(); say(text); }} />
        : bots.length === 0 ? <p>Only a managed bot of this computer can own an account. Create one on the <AppLink href="/bots" className={LINK}>Bots page</AppLink>.</p>
          : connections.length === 0 ? <p>No project has a connected server with a key, so there is nothing to give to one bot.</p>
            : <div><Button ref={assigningButton} variant="ghost" className={TALL} onClick={assigning.show}>Choose an owner</Button></div>}
    </Shell>
  );
}
