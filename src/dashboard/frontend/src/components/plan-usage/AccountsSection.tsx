/**
 * AccountsSection — every account of a provider in the usage drill-in
 * (PAN-6058 FR-2, FR-3, FR-6). Rows carry a health-coloured gauge of the
 * account's fullest window and a check on the active account. Clicking
 * another account pins it (`POST /api/plan-usage/accounts/switch`):
 * reset-first routing ranks it first from then on, and "Use automatic order"
 * clears the pin. Accounts that cannot be used sit in their own groups: Not
 * checked, Signed out (with an inline Sign in) and Usage unavailable. Add
 * account opens CLIProxy's login in a dashboard terminal, and the native row's
 * "Sign in with another account…" opens the guided native swap.
 *
 * `readOnly` (another machine's snapshot, the phone view) renders plain rows
 * and no button at all, and so does every provider other than Claude and
 * Codex: the account routes act on those two only.
 */
import type { PlanUsageAccount, PlanUsageProvider } from '@overdeck/contracts';
import { Check, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { NativeSwapDialog } from './NativeSwapDialog';
import { openSignInTerminal, startSignIn, switchAccount, type StillOnOldConversation, type SwitchResult } from './planUsageActions';
import { SwitchNotice } from './SwitchNotice';
import { accountGroup, headline, health, healthFill, initials, shownPercent, type AccountGroup, type UsageUnit } from './usageFormat';

export interface AccountsSectionProps {
  provider: PlanUsageProvider;
  unit: UsageUnit;
  readOnly?: boolean;
  onSwitched?: (result: SwitchResult) => void;
}

function detailLine(account: PlanUsageAccount, pinned: boolean): string {
  let base: string;
  if (account.isNative) base = `${account.label} · this machine`;
  // PAN-6055: from the key, since a hub or HTTP-source account with no reading has no source.
  else if (account.key.includes(':hub:')) base = 'CLIProxy hub · read only';
  else if (account.key.startsWith('http:')) base = 'HTTP quota source';
  else base = `CLIProxy pool · ${account.label}.json${account.routingRank === null || pinned ? '' : ` · routing rank ${account.routingRank}`}`;
  return pinned ? `${base} · pinned, routes first` : base;
}

/** Only the native sign-in and this machine's CLIProxy pool accounts can be pinned. */
function switchable(account: PlanUsageAccount): boolean {
  return account.isNative || account.key.includes(':pool:');
}

function Gauge({ account, unit }: { account: PlanUsageAccount; unit: UsageUnit }) {
  const top = headline(account);
  if (!top) return null;
  const value = shownPercent(top.usedPercent, unit);
  return (
    <span className="flex shrink-0 items-center gap-1.5" data-testid="plan-usage-account-gauge">
      <span className="relative h-1.5 w-10 overflow-hidden rounded-sm bg-muted">
        <i className={`absolute inset-y-0 left-0 ${healthFill(health(top.usedPercent, top.limitReached))}`} style={{ width: `${value}%` }} />
      </span>
      <span className="font-mono-ui text-xs">{value}%</span>
    </span>
  );
}

function RowBody({ account, active, pinned, unit, trailing }: {
  account: PlanUsageAccount; active: boolean; pinned: boolean; unit: UsageUnit; trailing?: ReactNode;
}) {
  return (
    <>
      <span className="inline-flex w-3.5 text-foreground">{active && <Check className="h-3.5 w-3.5" aria-label="Active account" />}</span>
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] font-medium text-muted-foreground">
        {initials(account.label)}
      </span>
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="truncate">
          {account.label}
          {account.plan && <span className="text-muted-foreground"> · {account.plan}</span>}
        </span>
        <span className="truncate text-[11.5px] text-muted-foreground">{detailLine(account, pinned)}</span>
      </span>
      {trailing ?? <Gauge account={account} unit={unit} />}
    </>
  );
}

/** The providers whose accounts can be switched, signed in or added (PAN-6058). */
const ACTION_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

const ROW = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px]';

const GROUP_TITLE: Record<Exclude<AccountGroup, 'main'>, string> = {
  'not-checked': 'Not checked',
  'signed-out': 'Signed out',
  unavailable: 'Usage unavailable',
};

export function AccountsSection({ provider, unit, readOnly = false, onSwitched }: AccountsSectionProps) {
  // Account actions exist only for Claude and Codex (the routes accept no other provider);
  // every other provider's accounts, and any read-only view, render as plain rows.
  const locked = readOnly || !ACTION_PROVIDERS.has(provider.id);
  const [switching, setSwitching] = useState<string | null>(null);
  /** The last switch's conversations still on the old account (cleared when the drill-in remounts). */
  const [notice, setNotice] = useState<{ fromLabel: string; stillOnOld: StillOnOldConversation[] } | null>(null);
  const [swapping, setSwapping] = useState(false);
  const groups: Record<AccountGroup, PlanUsageAccount[]> = { main: [], 'not-checked': [], 'signed-out': [], unavailable: [] };
  for (const account of provider.accounts) groups[accountGroup(account)].push(account);

  const doSwitch = async (accountKey: string | null) => {
    const fromLabel = provider.accounts.find((account) => account.key === provider.activeAccountKey)?.label ?? 'the previous account';
    setSwitching(accountKey ?? 'automatic');
    const result = await switchAccount({ provider: provider.id as 'claude' | 'codex', accountKey });
    setSwitching(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    onSwitched?.(result.body);
    if (result.body.note) toast(result.body.note);
    setNotice(result.body.stillOnOld.length > 0 ? { fromLabel, stillOnOld: result.body.stillOnOld } : null);
  };

  const signIn = async (target: 'native' | 'pool', title: string) => {
    const result = await startSignIn({ provider: provider.id as 'claude' | 'codex', target });
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    await openSignInTerminal(result.body.sessionName, title);
    if (target === 'pool') toast('Finish signing in in the new window. The account appears after the next refresh.');
  };

  const mainRow = (account: PlanUsageAccount) => {
    const active = account.key === provider.activeAccountKey;
    const pinned = account.key === provider.preferredAccountKey;
    const body = (
      <RowBody
        account={account}
        active={active}
        pinned={pinned}
        unit={unit}
        trailing={switching === account.key ? <span className="shrink-0 text-[11.5px] text-muted-foreground">Switching…</span> : undefined}
      />
    );
    if (locked || !switchable(account)) {
      return <div key={account.key} className={ROW} data-testid={`plan-usage-account-${account.key}`}>{body}</div>;
    }
    return (
      <div key={account.key}>
        <button
          type="button"
          className={`list-row ${ROW}`}
          disabled={switching !== null}
          aria-current={active ? 'true' : undefined}
          onClick={() => { if (!active) void doSwitch(account.key); }}
          data-testid={`plan-usage-account-${account.key}`}
        >
          {body}
        </button>
        {account.isNative && (
          <button
            type="button"
            className="ml-[52px] text-[11.5px] text-primary hover:underline"
            onClick={() => setSwapping(true)}
          >
            Sign in with another account…
          </button>
        )}
      </div>
    );
  };

  const groupRow = (account: PlanUsageAccount, group: Exclude<AccountGroup, 'main'>) => {
    let trailing: ReactNode;
    if (group === 'signed-out') {
      trailing = locked ? null : (
        <button
          type="button"
          className="list-row shrink-0 rounded-md border border-border px-2 py-0.5 text-[11.5px]"
          onClick={() => void signIn(account.isNative ? 'native' : 'pool', `Sign in to ${provider.name}`)}
        >
          Sign in
        </button>
      );
    } else if (group === 'not-checked') {
      trailing = <span className="shrink-0 text-[11.5px] text-muted-foreground" title="Updates when this account is next read">Not checked</span>;
    } else {
      trailing = <span className="max-w-[45%] shrink-0 truncate text-[11.5px] text-muted-foreground" title={account.error ?? undefined}>{account.error ?? 'No usage reported'}</span>;
    }
    return (
      <div key={account.key} className={ROW} data-testid={`plan-usage-account-${account.key}`}>
        <RowBody account={account} active={false} pinned={account.key === provider.preferredAccountKey} unit={unit} trailing={trailing} />
      </div>
    );
  };

  return (
    <div className="mx-1 mb-1 mt-2.5" data-testid="plan-usage-accounts">
      {notice && !locked && (
        <div className="-mx-2 mb-2">
          <SwitchNotice providerName={provider.name} fromLabel={notice.fromLabel} stillOnOld={notice.stillOnOld} onDone={() => setNotice(null)} />
        </div>
      )}
      <div className="flex items-center justify-between px-2 pb-1">
        <span className="eyebrow">Accounts</span>
        <span className="text-[11.5px] text-muted-foreground">{unit === 'left' ? 'Left' : 'Used'}</span>
      </div>
      {groups.main.map(mainRow)}
      {provider.preferredAccountKey != null && !locked && (
        <button
          type="button"
          className="ml-2 mt-0.5 text-[11.5px] text-primary hover:underline disabled:opacity-50"
          disabled={switching !== null}
          onClick={() => void doSwitch(null)}
        >
          Use automatic order
        </button>
      )}
      {(['not-checked', 'signed-out', 'unavailable'] as const).map((group) => groups[group].length > 0 && (
        <div key={group} className="mt-2" data-testid={`plan-usage-accounts-${group}`}>
          <div className="eyebrow px-2 pb-1">{GROUP_TITLE[group]}</div>
          {groups[group].map((account) => groupRow(account, group))}
        </div>
      ))}
      {swapping && !locked && (
        <NativeSwapDialog
          provider={provider}
          onClose={() => setSwapping(false)}
          onChanged={(stillOnOld) => {
            toast.success(`Signed in with a different ${provider.name} account.`);
            setNotice(stillOnOld.length > 0 ? { fromLabel: 'the previous sign-in', stillOnOld } : null);
          }}
        />
      )}
      {!locked && (
        <button
          type="button"
          className={`list-row ${ROW} mt-1 text-muted-foreground`}
          onClick={() => void signIn('pool', `Add a ${provider.name} account`)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
          Add account
        </button>
      )}
    </div>
  );
}
