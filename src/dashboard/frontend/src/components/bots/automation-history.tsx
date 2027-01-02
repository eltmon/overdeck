/**
 * PAN-8192 WI-3: the rules that give managed bots work by themselves, at `/bots?view=rules`, with their runs.
 *
 * - A rule is a draft until the operator, signed in here, reads what it would do and switches it on. The digest that goes back
 *   names exactly the version and the readers on the screen, so a rule that changed meanwhile is not switched on.
 * - What became of a run and what became of its answer for a connected chat are two things, and are shown as two things. A
 *   canceled run can have sent nothing; a finished one can wait to send, or may not write there any more.
 * - Run now, cancel, run again and pause change the rule or one run. None of them gives the bot a permission.
 *
 * Names, tasks and reasons can come from bots and chats and are shown as text (`plain`).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { managedBotRuleEventText, managedBotRuleWhen, type ManagedBotEntry, type ManagedBotRule, type ManagedBotRuleDelivery, type ManagedBotRuleDetail, type ManagedBotRuleRun, type ManagedBotRuleState } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact, RuleForm, RulePreview } from './automation-form';
import { touchable } from './chats-thread';
import { type BotsTarget, goToBots, useBotsAddress } from './managedBotChatsApi';
import { useWhyNotReady } from './managedBotSurfacesApi';
import { useKept } from './surfaces-back';
import { changeManagedBotRule, MANAGED_BOT_RULES_QUERY_KEY, useManagedBotRule, useManagedBotRules } from './managedBotRulesApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY, type ManagedBotAnswer } from './managedBotsApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const BADGE = 'inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium';
const HINT = 'text-xs text-muted-foreground';

/** In the order on the page: first what a person has to do something about. */
const STATE_ORDER: readonly ManagedBotRuleState[] = ['draft', 'enabled', 'paused', 'done', 'removed'];
const STATE_WORDS: Record<ManagedBotRuleState, string> = { draft: 'Draft', enabled: 'On', paused: 'Paused', done: 'Done', removed: 'Removed' };
const stateWord = (state: ManagedBotRuleState, isOperator: boolean): string => (state !== 'draft' ? STATE_WORDS[state] : isOperator ? 'Waits for your yes' : 'Waits for the operator');

const RUN_WORDS: Record<ManagedBotRuleRun['state'], string> = {
  due: 'Waits to begin', claimed: 'Waits to begin', admitted: 'The bot has it', finished: 'Finished', skipped: 'Skipped', failed: 'Failed', canceled: 'Canceled',
};
const DELIVERY_WORDS: Record<ManagedBotRuleDelivery['state'], string> = {
  pending: 'waits to be sent', sending: 'on its way', delivered: 'delivered', unknown: 'nobody knows whether it arrived. Overdeck looks for it before it sends it again',
  blocked: 'not sent, here or anywhere else', failed: 'could not be sent', canceled: 'stopped, nothing was sent',
};
const ACTIONS: Record<string, string> = {
  create: 'wrote it', edit: 'changed it', enable: 'switched it on', pause: 'paused it', run: 'ran it once', rerun: 'ran a run again', cancel: 'stopped a run', remove: 'removed it',
};

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const isOpenRun = ({ state }: ManagedBotRuleRun): boolean => state === 'due' || state === 'claimed' || state === 'admitted';

function deliveryText({ state, to, reason, nextAt }: ManagedBotRuleDelivery): string {
  return [`Answer to ${plain(to)}: ${DELIVERY_WORDS[state]}.`, reason && plain(reason), nextAt && `Overdeck tries again at ${when(nextAt)}.`].filter(Boolean).join(' ');
}

function subjectText({ event, actor, ref, branch, head }: NonNullable<ManagedBotRuleRun['subject']>): string {
  const about = ref === null ? null : `${plain(ref)}${head === null ? '' : ` at commit ${head.slice(0, 7)}`}`;
  return [`Because ${managedBotRuleEventText(event)}`, actor && `by ${plain(actor)}`, about && `about ${about}`, branch && `on ${plain(branch)}`].filter(Boolean).join(', ');
}

/** The rules of the page a person is on: of all bots, or of one (PAN-8200). */
const rulesHere = ({ bot, view }: ReturnType<typeof useBotsAddress>): BotsTarget => (bot !== null && view === 'automations' ? { bot, view } : { view: 'rules' });
const NO_IDS: readonly string[] = [];

/** Sends a change, unless another one is still on its way. True when it was made. */
type Run = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => Promise<boolean>;

function RunRow({ run, rule, onRun }: { run: ManagedBotRuleRun; rule: ManagedBotRule; onRun: Run }) {
  const { id, state, delivery, chat, reason, subject, dueAt } = run;
  const { version } = rule;
  const isOpen = isOpenRun(run);
  // The place is that of the rule now, so this is only said of a run of the same version.
  const sentNothing = !isOpen && delivery === null && rule.destination.kind === 'room' && run.ruleVersion === version ? `Answer to ${plain(rule.destination.label ?? 'the thread')}: there is none, so nothing was sent.` : null;
  const button = (label: string, act: () => void) => <button type="button" className={BUTTON} aria-label={`${label}: ${when(dueAt)}`} onClick={act}>{label}</button>;
  const stop = (done: string) => void onRun(() => changeManagedBotRule(rule.id, { action: 'cancel', version, run: id }), done);
  return (
    <li data-testid="bot-rule-run" data-state={state} data-delivery={delivery?.state} className="px-3 py-2">
      <p className="text-sm text-foreground"><span className="font-medium">{RUN_WORDS[state]}</span> <time dateTime={dueAt} className={HINT}>{when(dueAt)}</time></p>
      {subject && (
        <p className={`break-words ${HINT}`}>
          {subjectText(subject)}.{subject.url && <>{' '}<a href={subject.url} target="_blank" rel="noreferrer noopener" className="text-primary underline-offset-2 hover:underline">Look at it</a></>}
        </p>
      )}
      {reason && <p className="break-words text-sm text-foreground">{plain(reason)}</p>}
      {(delivery || sentNothing) && <p data-testid="bot-rule-delivery" className="break-words text-sm text-foreground">{delivery ? deliveryText(delivery) : sentNothing}</p>}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {chat !== null && button('Open the chat', () => goToBots({ bot: rule.botId, chat }))}
        {isOpen && button('Cancel the run', () => stop('The run is stopped.'))}
        {!isOpen && delivery?.state === 'pending' && button('Do not send it', () => stop('The answer is not sent. The run stays as it was.'))}
        {!isOpen && delivery?.state === 'unknown' && delivery.nextAt !== null && button('Do not send it again', () => stop('It is not sent again. It may be there already.'))}
        {!isOpen && rule.state === 'enabled' && button('Run again', () => void onRun(() => changeManagedBotRule(rule.id, { action: 'rerun', version, run: id }), 'It runs once more.'))}
      </div>
    </li>
  );
}

function RuleDetail({ detail, isStale, onRun }: { detail: ManagedBotRuleDetail; isStale: boolean; onRun: Run }) {
  const confirm = useConfirm();
  const { rule, preview, runs, history, mayConfirm } = detail;
  const { id, version, state, trigger } = rule;
  const name = plain(rule.name);
  const isOn = state === 'enabled';
  const here = rulesHere(useBotsAddress());
  const notReady = useWhyNotReady(rule.botId);
  const button = (label: string, act: () => void, style = BUTTON, isOff = false) => <button type="button" className={style} aria-label={`${label}: ${name}`} disabled={isOff} onClick={act}>{label}</button>;

  async function remove() {
    const yes = await confirm({ title: `Remove “${name}”?`, message: 'It starts nothing any more. A run that has begun goes on, and its chat stays.', confirmLabel: 'Remove the rule', cancelLabel: 'Keep it', variant: 'destructive' });
    if (yes) await onRun(() => changeManagedBotRule(id, { action: 'remove', version }), `“${name}” is removed.`);
  }

  return (
    <>
      <RulePreview preview={preview}><Fact name="Task">{plain(rule.task)}</Fact></RulePreview>
      {trigger.kind === 'event' && trigger.source === 'webhook' && <p className={`mt-2 break-words ${HINT}`}>To get its address, run <code>pan triggers add &lt;name&gt; --bot-rule {id}</code> in a terminal.</p>}
      {!isOn && !mayConfirm && <p className={`mt-2 ${HINT}`}>Only the operator can switch it on, signed in to this page.</p>}
      {!isOn && mayConfirm && preview.digest === null && <p className={`mt-2 ${HINT}`}>It cannot be switched on while it cannot answer there. Edit it first.</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {/* What is on the screen may be old, and a yes is for what somebody read. */}
        {!isOn && mayConfirm && preview.digest !== null && !isStale && button('Confirm and switch on', () => void onRun(() => changeManagedBotRule(id, { action: 'enable', version, digest: preview.digest! }), `“${name}” is on.`), PRIMARY)}
        {isOn && button('Run now', () => void onRun(() => changeManagedBotRule(id, { action: 'run', version }), 'It runs now.'), BUTTON, notReady !== null)}
        {isOn && button('Pause', () => void onRun(() => changeManagedBotRule(id, { action: 'pause', version }), `“${name}” is paused. A run that has begun goes on${rule.destination.kind === 'room' ? ', but its answer stays in its chat here' : ''}.`))}
        {button('Edit', () => goToBots({ ...here, rule: id }))}
        {button('Remove', () => void remove())}
      </div>
      {isOn && notReady && <p className={`mt-2 ${HINT}`}>{notReady} It can run after that.</p>}
      <h4 className="mt-4 text-sm font-medium text-foreground">Runs</h4>
      {runs.length === 0
        ? <p className="text-sm text-muted-foreground">It has not run yet.</p>
        : <ul aria-label={`Runs of ${name}`} className="mt-1 divide-y divide-border rounded-lg border border-border">{runs.map((run) => <RunRow key={run.id} run={run} rule={rule} onRun={onRun} />)}</ul>}
      <h4 className="mt-4 text-sm font-medium text-foreground">Changes</h4>
      <ol aria-label={`Changes of ${name}`} className="mt-1 space-y-1 text-sm">
        {history.map((event) => (
          <li key={event.seq} className="sm:flex sm:gap-3">
            <time dateTime={event.at} className="block shrink-0 text-xs leading-5 text-muted-foreground">{when(event.at)}</time>
            <span className="min-w-0 break-words text-foreground">{plain(event.by)} {ACTIONS[event.action] ?? plain(event.action)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

function OpenRule({ ruleId, onRun }: { ruleId: string; onRun: Run }) {
  const detail = useManagedBotRule(ruleId);
  if (detail.data) return <RuleDetail detail={detail.data} isStale={detail.isError} onRun={onRun} />;
  return detail.isError ? <p role="alert" className="text-sm text-destructive">Could not load it. {detail.error.message}</p> : <p className="text-sm text-muted-foreground">Loading…</p>;
}

function RuleRow({ rule, isOperator, isOpen, onToggle, onRun }: { rule: ManagedBotRule; isOperator: boolean; isOpen: boolean; onToggle: () => void; onRun: Run }) {
  const moreId = useId();
  const { state, lastRun, nextFireAt } = rule;
  const name = plain(rule.name);
  const times = [
    nextFireAt === null ? null : `Next: ${when(nextFireAt)}`,
    lastRun ? `Last: ${when(lastRun.dueAt)}, ${RUN_WORDS[lastRun.state].toLowerCase()}` : 'It has not run yet',
  ].filter(Boolean).join(' · ');
  return (
    <li data-testid="bot-rule" data-state={state} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{name}</h3>
        <span className={`${BADGE} ${state === 'draft' ? 'badge-bg-warning badge-border-warning text-warning-foreground' : 'badge-bg-muted border-border text-muted-foreground'}`}>{stateWord(state, isOperator)}</span>
      </div>
      <p className={`break-words ${HINT}`}>{[rule.botName, `for ${rule.mine ? 'you' : plain(rule.owner.label)}`, rule.projectKey, rule.proposedByBot ? 'proposed by the bot' : null].filter(Boolean).join(' · ')}</p>
      <p className="mt-1 break-words text-sm text-foreground">{plain(managedBotRuleWhen(rule.trigger))}</p>
      <p data-testid="bot-rule-times" className={HINT}>{times}</p>
      {lastRun?.delivery && lastRun.delivery.state !== 'delivered' && <p className={`break-words ${HINT}`}>{deliveryText(lastRun.delivery)}</p>}
      <button type="button" className={`${BUTTON} mt-2`} aria-expanded={isOpen} aria-controls={moreId} aria-label={`${isOpen ? 'Less' : 'More'}: ${name}`} onClick={onToggle}>{isOpen ? 'Less' : 'More'}</button>
      {isOpen && <div id={moreId} className="mt-3"><OpenRule ruleId={rule.id} onRun={onRun} /></div>}
    </li>
  );
}

/** The form of the address. An edit waits for the rule as it is now. */
function RulePage({ ruleId, bots, here, onSaved }: { ruleId: string; bots: readonly ManagedBotEntry[] | null; here: BotsTarget; onSaved: (rule: ManagedBotRule) => void }) {
  const close = () => goToBots(here);
  const isNew = ruleId === 'new';
  return (
    <div data-testid="bot-rule-form" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={close}>Back to Rules</button>
      <h1 className="mt-4 text-xl font-medium text-foreground">{isNew ? 'New rule' : 'Edit the rule'}</h1>
      <p className="mt-1 text-sm text-muted-foreground">It is saved as a draft and does nothing until the operator switches it on.</p>
      {bots === null ? <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
        : isNew ? <RuleForm rule={null} bots={bots} onSaved={onSaved} onClose={close} /> : <EditRule ruleId={ruleId} bots={bots} onSaved={onSaved} onClose={close} />}
    </div>
  );
}

function EditRule({ ruleId, ...form }: { ruleId: string; bots: readonly ManagedBotEntry[]; onSaved: (rule: ManagedBotRule) => void; onClose: () => void }) {
  const detail = useManagedBotRule(ruleId);
  if (detail.data) return <RuleForm rule={detail.data.rule} {...form} />;
  return detail.isError ? <p role="alert" className="mt-4 text-sm text-destructive">Could not load the rule. {detail.error.message}</p> : <p className="mt-4 text-sm text-muted-foreground">Loading…</p>;
}

const useBotList = () => useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: 5000, retry: false, networkMode: 'always' });

/** `botId`: only the rules of this bot, on its own page. */
export function HistoryManagedBotAutomation({ botId = null }: { botId?: string | null }) {
  const queryClient = useQueryClient();
  const location = useBotsAddress();
  const { rule: address } = location;
  const here = rulesHere(location);
  const rules = useManagedBotRules();
  const directory = useBotList();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [openIds, setOpenIds] = useKept('rules/open', NO_IDS);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isBusy = useRef(false);
  const isOperator = directory.data?.mayManage === true;
  const bots = directory.data ? directory.data.bots.filter((bot): bot is ManagedBotEntry => bot.kind === 'managed' && (botId === null || bot.id === botId)) : directory.isError ? [] : null;

  // The button that led here, or the form, is gone with its page.
  useEffect(() => { if (address === null) headingRef.current?.focus(); }, [address]);

  const onRun: Run = async (change, done) => {
    if (isBusy.current) return false;
    isBusy.current = true;
    setError(null);
    setNotice('');
    const answer = await change();
    // Also after a refusal: often the rule or the run has moved on.
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_RULES_QUERY_KEY });
    isBusy.current = false;
    if (answer.ok) setNotice(done);
    else setError(answer.failure.error);
    // The button that held the keyboard is often gone now.
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus();
    });
    return answer.ok;
  };

  function saved({ id, name }: ManagedBotRule) {
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOT_RULES_QUERY_KEY });
    setError(null);
    setNotice(`“${plain(name)}” is saved as a draft. ${isOperator ? 'Read what it would do, then switch it on.' : 'The operator has to switch it on.'}`);
    setOpenIds((ids) => [...ids, id]);
    goToBots(here, { replace: true });
  }

  if (address !== null) return <RulePage key={address} ruleId={address} bots={bots} here={here} onSaved={saved} />;

  const shown = (rules.data ?? []).filter((rule) => botId === null || rule.botId === botId).sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.name.localeCompare(b.name));
  return (
    <div data-testid="bot-rules" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 text-xl font-medium text-foreground">Rules</h1>
      <p className="mt-1 text-sm text-muted-foreground">What gives your bots work at a time, or when something happens. A rule gives a bot no permission.</p>
      {/* The rule that was changed can be far down the page, so this stays at the edge of the screen. */}
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="py-2 text-sm text-destructive">{error}</p>}
        {rules.isError && (
          <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">
            {rules.data ? 'These rules may be old.' : 'Could not load the rules.'} {rules.error.message}
            <button type="button" className={BUTTON} onClick={() => void rules.refetch()}>Try again</button>
          </p>
        )}
      </div>
      <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({ ...here, rule: 'new' })}>New rule</button>
      {rules.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the rules…</p>}
      {rules.data && shown.length === 0 && <p className="mt-4 text-sm text-muted-foreground">No rules yet. Make one to give a bot work every morning, or when checks fail.</p>}
      {shown.length > 0 && (
        <ul aria-label="Rules" className="mt-4 divide-y divide-border rounded-lg border border-border">
          {shown.map((rule) => (
            <RuleRow
              key={rule.id} rule={rule} isOperator={isOperator} onRun={onRun} isOpen={openIds.includes(rule.id)}
              onToggle={() => setOpenIds((ids) => (ids.includes(rule.id) ? ids.filter((id) => id !== rule.id) : [...ids, rule.id]))}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** On the Bots page: how many there are, and the way to them. */
export function ManagedBotRulesEntry() {
  const rules = useManagedBotRules();
  const count = (state: ManagedBotRuleState): number => (rules.data ?? []).filter((rule) => rule.state === state).length;
  const drafts = count('draft');
  return (
    <section aria-labelledby="bot-rules-heading" className="mt-6">
      <h2 id="bot-rules-heading" className="text-base font-medium text-foreground">Rules</h2>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-sm text-muted-foreground">
          Give a bot work at a time, or when something happens.{rules.data ? ` ${count('enabled')} on${drafts === 0 ? '' : `, ${drafts} waiting to be switched on`}.` : ''}
        </p>
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'rules' })}>Show rules</button>
      </div>
    </section>
  );
}
