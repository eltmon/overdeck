/**
 * PAN-8187 WI-3: "Requests and approvals" on the Bots page, the operator's private view.
 *
 * Asking a bot and approving what it does are two things, and this section keeps them apart. A step that
 * waits is shown with everything the decision covers: who asked, through which bots, by which access,
 * the exact action, target, version and arguments, and until when. Approve counts for that step once.
 * Letting somebody ask is a separate form, and whether the bot may answer them by itself is a separate
 * choice in it.
 *
 * What a step holds comes from a bot, so it is only ever shown as text, and characters that hide or
 * reorder text are written out (`plain`). The person who asked never sees any of it. The server decides
 * who gets this view; for everybody else the section is not there.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_GRANTEE_KINDS, type ManagedBotAuthorityOverview, type ManagedBotEffectStatus, type ManagedBotGrant, type ManagedBotPrincipal, type ManagedBotReceipt, type ManagedBotWaitingEffect } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { AskFacts, isAsk } from './apps-ask';
import { afterNo, StepDetails, stepName } from './apps-step';
import { plain } from './bot-text';
import { appWords } from './managedBotAppsApi';
import { goToBots } from './managedBotChatsApi';
import { addGrant, type AuthorityFailure, decideEffect, MANAGED_BOT_AUTHORITY_QUERY_KEY, revokeGrant, useManagedBotAuthority, useMayDecide } from './managedBotAuthorityApi';

export { plain };

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** A person's name can hold hidden characters as well. */
const nameOf = (principal: ManagedBotPrincipal): string => plain(principal.label);
const idOf = (principal: ManagedBotPrincipal): string => plain(principal.id);
const isGrantee = (principal: ManagedBotPrincipal): boolean => (MANAGED_BOT_GRANTEE_KINDS as readonly string[]).includes(principal.kind);
const samePrincipal = (a: ManagedBotPrincipal, b: ManagedBotPrincipal): boolean => a.kind === b.kind && a.id === b.id;

const STATUS_TEXT: Record<ManagedBotEffectStatus, string> = {
  waiting: 'It still waits.',
  running: 'It is running.',
  done: 'It is done.',
  failed: 'It did not work, and nothing was changed.',
  unknown: 'Overdeck does not know whether it happened. Check the target. It will not run again.',
  denied: 'It was denied.',
  refused: 'A rule does not allow it.',
  expired: 'Its time was over.',
  revoked: 'The access behind it was taken away.',
  changed: 'The target has changed since the bot asked.',
};

/** These came from a decision. The others ended the step without one. */
const DECIDED: ReadonlySet<ManagedBotEffectStatus> = new Set(['running', 'done', 'failed', 'unknown', 'denied']);

const RECEIPT_TEXT: Record<string, (who: string, bot: string, step: string) => string> = {
  'request:filed': (who, bot) => `${who} asked ${bot} for work.`,
  'request:refused': (who, bot) => `${who} asked ${bot} and was refused.`,
  'request:started': (who, bot) => `${bot} started the work ${who} asked for.`,
  'request:ended': (who, bot) => `${bot} finished the work ${who} asked for.`,
  'request:stopped': (who, bot) => `The work ${who} asked ${bot} for was stopped.`,
  'grant:granted': (who, bot) => `You let ${who} ask ${bot}.`,
  'grant:revoked': (who, bot) => `You took away the access of ${who} to ${bot}.`,
  'grant:app-added': (_who, bot, step) => `You began to connect ${step} for ${bot}.`,
  'grant:app-connected': (_who, bot, step) => `You signed in to ${step} for ${bot}.`,
  'grant:app-changed': (_who, bot, step) => `You changed what ${bot} reaches with ${step}.`,
  'grant:app-removed': (_who, bot, step) => `You disconnected ${step} from ${bot}.`,
  'authorization:approved': (_who, bot, step) => `You approved ${step} for ${bot}.`,
  'authorization:denied': (_who, bot, step) => `You denied ${step} for ${bot}.`,
  'effect:waiting': (_who, bot, step) => `${bot} asked for ${step}.`,
  'effect:running': (_who, bot, step) => `${bot} started ${step}, which needs no approval.`,
  'effect:done': (_who, bot, step) => `${bot} did ${step}.`,
  'effect:failed': (_who, bot, step) => `${step} of ${bot} did not work.`,
  'effect:unknown': (_who, bot, step) => `Nobody knows whether ${step} of ${bot} happened.`,
  'effect:refused': (_who, bot, step) => `${bot} asked for ${step}, and a rule refused it.`,
  'effect:expired': (_who, bot, step) => `${step} of ${bot} waited too long.`,
  'effect:revoked': (_who, bot, step) => `${step} of ${bot} lost its access.`,
  'effect:changed': (_who, bot, step) => `${step} of ${bot} was stopped, because its target had changed.`,
};

export function receiptText(receipt: ManagedBotReceipt, bot: string): string {
  const who = receipt.principal.kind === 'operator' ? 'You' : nameOf(receipt.principal);
  const [, kind, access] = /^app\.(google|composio|host) (.+)$/.exec(receipt.action ?? '') ?? [];
  const step = kind && access ? appWords(kind, access).title : !receipt.action || receipt.action === 'other' ? 'an unknown step' : receipt.action;
  return RECEIPT_TEXT[`${receipt.kind}:${receipt.outcome}`]?.(who, bot, step) ?? `${receipt.kind} ${receipt.outcome}: ${bot}`;
}

function accessText({ grant, principal }: ManagedBotWaitingEffect): string {
  if (principal.kind === 'operator') return 'Your own request';
  if (!grant) return 'The access behind it has ended';
  return `You let them ask on ${when(grant.createdAt)}${grant.expiresAt ? `, until ${when(grant.expiresAt)}` : ''}`;
}

/** Why a decision did not count, and how things stand now. `now` is the list as it was read afterwards, or null when that failed too. */
function whyNot(step: string, effectId: string, { code, error, effect }: AuthorityFailure, now: ManagedBotAuthorityOverview | null): string {
  if (effect) return DECIDED.has(effect.status) ? `${step} was decided before, here or on another device. Your decision changed nothing. ${STATUS_TEXT[effect.status]}` : `${step} was not run. ${STATUS_TEXT[effect.status]} If it is still needed, the bot has to ask again.`;
  if (code !== 'unreachable' || !now) return error;
  return now.waiting.some((entry) => entry.effect.id === effectId) ? `No answer came, and ${step} still waits. Decide again.` : `No answer came to your decision. ${outcomeOf(effectId, now)}`;
}

function StepCard({ entry, busy, onDecide, onRevoke }: { entry: ManagedBotWaitingEffect; busy: boolean; onDecide: (decision: 'approve' | 'deny') => void; onRevoke: (grant: ManagedBotGrant) => void }) {
  const { effect, principal, grant, chain, tool } = entry;
  const step = stepName(entry);
  const bot = chain.at(-1)?.botName ?? effect.botId;
  const ask = isAsk(entry);
  const facts: Array<[string, ReactNode]> = [
    ['Step', step],
    ['On', tool ? `${plain(tool.operation)}, account ${tool.account.slice(0, 12)}` : plain(effect.resource)],
    ...(effect.revision === null ? [] : [['Version', plain(effect.revision)] as [string, string]]),
    ['Asked by', principal.kind === 'operator' ? 'You' : `${nameOf(principal)} (${idOf(principal)}), through ${entry.source}`],
    ['Path', [principal.kind === 'operator' ? 'You' : nameOf(principal), ...chain.map((hop) => hop.botName)].join(' → ')],
    ['Access', accessText(entry)],
    ['Runs on', `${entry.hostLabel}${entry.projectKey === null ? '' : `, project ${entry.projectKey}`}`],
    ['Open until', when(effect.expiresAt)],
  ];
  // Not `disabled` while a change runs: that would drop the keyboard focus.
  const button = (label: string, name: string, run: () => void, className = formStyles.button) => (
    <button type="button" className={`${className} aria-disabled:opacity-60`} aria-label={name} aria-disabled={busy} onClick={() => { if (!busy) run(); }}>{label}</button>
  );
  return (
    <li data-testid="managed-bot-step" data-step={effect.id} tabIndex={-1} className="px-4 py-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
      <p className="text-sm text-foreground"><span className="font-medium">{bot}</span> asks to do one step</p>
      <dl className="mt-2 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {facts.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="break-words text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {ask ? <AskFacts entry={entry} /> : <StepDetails args={effect.args} tool={tool} label={`${step} for ${bot}`} />}
      <div className="mt-3 flex flex-wrap gap-2">
        {ask
          ? button('Set it up', `Set it up: ${step} for ${bot}`, () => goToBots({ bot: effect.botId, view: 'apps', ...(entry.chatId === null ? {} : { chat: entry.chatId }) }), formStyles.primaryButton)
          : button('Approve once', `Approve once: ${step} for ${bot}`, () => onDecide('approve'), formStyles.primaryButton)}
        {button('Deny', `Deny ${step} for ${bot}`, () => onDecide('deny'))}
        {grant && button('Take away access', `Take away access: ${step} for ${bot}`, () => onRevoke(grant))}
      </div>
    </li>
  );
}

const DURATIONS: Array<[label: string, hours: string]> = [['Until I take it away', ''], ['1 day', '24'], ['30 days', '720']];

function GrantForm({ principal, bot, onClose, onSaved }: { principal: ManagedBotPrincipal; bot: ManagedBotAuthorityOverview['bots'][number]; onClose: () => void; onSaved: () => void }) {
  const who = nameOf(principal);
  const [answers, setAnswers] = useState(true);
  const [stops, setStops] = useState(true);
  const [hours, setHours] = useState('');
  const [projects, setProjects] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    const result = await addGrant(bot.id, principal, ['view', 'request', ...(answers ? ['reply' as const] : []), ...(stops ? ['stop' as const] : [])], [...projects], hours === '' ? null : Number(hours));
    setSaving(false);
    if (result.ok) onSaved();
    else setError(result.failure.error);
  }
  const check = (label: string, checked: boolean, set: (value: boolean) => void, autoFocus = false) => (
    <label className="flex items-start gap-2 text-sm text-foreground">
      <input type="checkbox" className="mt-1" autoFocus={autoFocus} checked={checked} onChange={(event) => set(event.target.checked)} />
      {label}
    </label>
  );
  return (
    <form
      aria-label={`Let ${who} ask ${bot.name}`}
      className="mt-3 space-y-3 rounded-lg border border-border p-4"
      onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
      onSubmit={(event) => { event.preventDefault(); if (!saving) void save(); }}
    >
      <p className="text-sm text-foreground">{who} can ask {bot.name} for work and see that work. They cannot approve a step, let others ask, or see your other work.</p>
      <p className="break-words text-xs text-muted-foreground">Who exactly: {idOf(principal)}</p>
      {check(`${bot.name} may answer ${who} without asking you`, answers, setAnswers, true)}
      {check(`${who} may stop the work they asked for`, stops, setStops)}
      {bot.projects.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-sm text-foreground">Projects they may ask about</legend>
          {bot.projects.map((key) => <div key={key}>{check(key, projects.includes(key), (on) => setProjects(on ? [...projects, key] : projects.filter((other) => other !== key)))}</div>)}
          <p className="text-xs text-muted-foreground">With none chosen, they can only ask things that need no project.</p>
        </fieldset>
      )}
      <label className="block text-sm text-foreground">For how long
        <select className={`${formStyles.select} mt-1`} value={hours} onChange={(event) => setHours(event.target.value)}>
          {DURATIONS.map(([label, value]) => <option key={label} value={value}>{label}</option>)}
        </select>
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={formStyles.button} onClick={onClose}>Cancel</button>
        <button type="submit" className={formStyles.primaryButton} aria-disabled={saving}>Let them ask</button>
      </div>
    </form>
  );
}

export function grantText(grant: ManagedBotGrant): string {
  return [
    grant.rights.includes('reply') ? 'the bot may answer them by itself' : 'each answer needs your approval',
    grant.projects === null ? "all the bot's projects" : grant.projects.length === 0 ? 'no projects' : grant.projects.join(', '),
    ...(grant.expiresAt ? [`until ${when(grant.expiresAt)}`] : []),
  ].join(' · ');
}

function List({ title, note = null, children }: { title: string; note?: string | null; children: ReactNode }) {
  return (
    <>
      <h3 className="mt-4 text-sm font-medium text-foreground">{title}</h3>
      {note && <p role="status" data-testid="managed-bot-steps-note" className="mt-1 text-sm text-muted-foreground">{note}</p>}
      <ul aria-label={title} className="mt-2 divide-y divide-border rounded-lg border border-border">{children}</ul>
    </>
  );
}

/** What became of a step that does not wait any more, from its newest receipt. */
function outcomeOf(effectId: string, { receipts, bots }: ManagedBotAuthorityOverview): string {
  const receipt = receipts.find((entry) => entry.effectId === effectId);
  const bot = receipt && bots.find(({ id }) => id === receipt.botId)?.name;
  return receipt ? `This step does not wait for you any more. ${receiptText(receipt, bot ?? 'a bot that is gone')}` : 'This step does not wait for you any more, and it is not in the newest part of the record.';
}

/** `takeFocus`: the person came from a chat or an item to decide about a step. `step`: which one. */
export function ReviewManagedBotAuthority({ takeFocus = false, step: named = null }: { takeFocus?: boolean; step?: string | null }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authority = useManagedBotAuthority();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [letting, setLetting] = useState<{ principal: ManagedBotPrincipal; botId: string } | null>(null);

  const { data } = authority;
  const mayDecide = useMayDecide(authority);
  const isReady = data != null;
  useEffect(() => {
    if (!takeFocus || !isReady) return;
    const card = named === null ? null : document.querySelector<HTMLElement>(`[data-step="${CSS.escape(named)}"]`);
    card?.scrollIntoView?.({ block: 'nearest' });
    (card ?? headingRef.current)?.focus({ preventScroll: card !== null });
  }, [takeFocus, isReady, named]);
  if (data === null) return null;
  const nameOfBot = (id: string): string => data?.bots.find((bot) => bot.id === id)?.name ?? 'a bot that is gone';
  /** The row that held the focus is often gone afterwards. */
  const settle = async (text: string) => {
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_AUTHORITY_QUERY_KEY });
    setNotice(text);
    headingRef.current?.focus();
  };

  async function decide(entry: ManagedBotWaitingEffect, decision: 'approve' | 'deny') {
    const { effect, principal } = entry;
    const step = stepName(entry);
    setBusy(true);
    setError(null);
    setNotice('');
    const result = await decideEffect(effect, decision);
    setBusy(false);
    if (result.ok) {
      const told = principal.kind === 'operator' ? '' : ` ${nameOf(principal)} sees only that a step was not allowed.`;
      return settle(decision === 'deny' ? [`You denied ${step}.${told}`, afterNo(entry)].filter(Boolean).join(' ') : `You approved ${step}. ${STATUS_TEXT[result.value.status]}`);
    }
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_AUTHORITY_QUERY_KEY });
    const read = queryClient.getQueryState<ManagedBotAuthorityOverview>(MANAGED_BOT_AUTHORITY_QUERY_KEY);
    setError(whyNot(step, effect.id, result.failure, read?.status === 'success' ? read.data ?? null : null));
  }

  async function revoke(grant: ManagedBotGrant) {
    const who = nameOf(grant.principal);
    const yes = await confirm({
      title: `Take away the access of ${who}?`,
      message: `${who} cannot ask ${nameOfBot(grant.botId)} any more. Their open work stops, and what waits for your approval is dropped. A step that already ran is not undone.`,
      confirmLabel: 'Take away',
      variant: 'destructive',
    });
    if (!yes) return;
    setBusy(true);
    setError(null);
    setNotice('');
    const result = await revokeGrant(grant);
    setBusy(false);
    if (result.ok) await settle(`${who} cannot ask ${nameOfBot(grant.botId)} any more.`);
    else setError(result.failure.error);
  }

  // The last refusal of each person at each bot, unless the operator decided about that access since. Newest first.
  const refused = (data?.receipts ?? []).filter((receipt, index, all) =>
    receipt.kind === 'request' && receipt.code === 'no-grant' && isGrantee(receipt.principal)
    && !all.slice(0, index).some((later) => (later.code === 'no-grant' || later.kind === 'grant') && later.botId === receipt.botId && samePrincipal(later.principal, receipt.principal)));
  const lettingBot = letting && data?.bots.find((bot) => bot.id === letting.botId);
  const closeForm = () => {
    setLetting(null);
    headingRef.current?.focus();
  };

  return (
    <section aria-labelledby="bot-authority-heading" className="mt-6" data-testid="managed-bot-authority">
      <h2 id="bot-authority-heading" ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground">Requests and approvals</h2>
      <p className="mt-1 text-sm text-muted-foreground">Letting somebody ask a bot does not let them approve what it does. You approve each sensitive step here.</p>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {authority.isError && (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          {data ? 'These requests may be old.' : 'Could not load the requests.'} {authority.error.message}
          <button type="button" className={formStyles.button} onClick={() => void authority.refetch()}>Try again</button>
        </p>
      )}
      {authority.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading requests…</p>}
      {data && (
        <>
          {named !== null && notice === '' && error === null && !data.waiting.some(({ effect }) => effect.id === named) && <p role="status" data-testid="managed-bot-step-outcome" className="mt-2 text-sm text-foreground">{outcomeOf(named, data)}</p>}
          {data.waiting.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">Nothing waits for you.</p> : (
            <List title="Waiting for you" note={mayDecide ? null : authority.isError ? 'You can decide when Overdeck answers again. Nothing is sent later.' : 'Looking whether these still wait…'}>
              {data.waiting.map((entry) => (
                <StepCard key={entry.effect.id} entry={entry} busy={busy || !mayDecide} onDecide={(decision) => void decide(entry, decision)} onRevoke={(grant) => void revoke(grant)} />
              ))}
            </List>
          )}
          {letting && lettingBot && (
            <GrantForm
              key={`${letting.botId}-${letting.principal.kind}-${letting.principal.id}`}
              principal={letting.principal}
              bot={lettingBot}
              onClose={closeForm}
              onSaved={() => {
                setLetting(null);
                void settle(`${nameOf(letting.principal)} can ask ${lettingBot.name} now. Their earlier request was not kept, so they have to ask again.`);
              }}
            />
          )}
          {refused.length > 0 && (
            <List title="Asked without access">
              {refused.map((receipt) => (
                <li key={receipt.seq} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="text-sm text-foreground">{nameOf(receipt.principal)} asked {nameOfBot(receipt.botId)} and was refused.</p>
                    <p className="break-words text-xs text-muted-foreground">{idOf(receipt.principal)} · {when(receipt.at)}</p>
                  </div>
                  {data.mayAdminister && data.bots.some((bot) => bot.id === receipt.botId && bot.status !== 'archived') && (
                    <button type="button" className={formStyles.button} aria-label={`Let them ask: ${nameOf(receipt.principal)}, ${nameOfBot(receipt.botId)}`} onClick={() => setLetting({ principal: receipt.principal, botId: receipt.botId })}>
                      Let them ask
                    </button>
                  )}
                </li>
              ))}
            </List>
          )}
          {data.grants.length > 0 && (
            <List title="Who may ask">
              {data.grants.map((grant) => (
                <li key={grant.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="text-sm text-foreground">{nameOf(grant.principal)} may ask {nameOfBot(grant.botId)}</p>
                    <p className="break-words text-xs text-muted-foreground">{idOf(grant.principal)} · {grantText(grant)}</p>
                  </div>
                  <button type="button" className={formStyles.button} aria-disabled={busy} aria-label={`Take away the access of ${nameOf(grant.principal)} to ${nameOfBot(grant.botId)}`} onClick={() => { if (!busy) void revoke(grant); }}>
                    Take away
                  </button>
                </li>
              ))}
            </List>
          )}
          {data.receipts.length > 0 && (
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer text-foreground">Record</summary>
              <ol aria-label="Record" className="mt-2 space-y-1">
                {data.receipts.map((receipt) => (
                  <li key={receipt.seq} className="text-foreground sm:flex sm:gap-3">
                    <time dateTime={receipt.at} className="block shrink-0 text-muted-foreground">{when(receipt.at)}</time>
                    <span className="min-w-0 break-words">{receiptText(receipt, nameOfBot(receipt.botId))}</span>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </>
      )}
    </section>
  );
}
