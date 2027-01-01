/**
 * "Which account do you have?" (PAN-8316): under a message that waits, or for the next one. Only accounts
 * that work on this computer are offered. Mockup: screens `account` and `none` of `docs/design/pan-8158`.
 */
import { useState } from 'react';
import { START_ACCOUNTS, type StartAccount } from '@overdeck/contracts';
import { HOME_VIEW_FAILED } from '../../../lib/homeView';
import { useChooseAccount } from '../../../lib/waitingStart';
import { usePrerequisitesReport } from '../usePrerequisitesReport';
import { ACCOUNT_NAMES } from './simpleAccount';
import { SIMPLE_BUTTON, SIMPLE_CHOICE, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { SimpleHeading } from './SimpleHeading';

const COSTS: Record<StartAccount, string> = {
  claude: 'Needs a paid plan',
  chatgpt: 'The account you use for ChatGPT',
  google: 'May also work without paying. 18 or older, not in every country',
};

const NEW_GOOGLE_ACCOUNT = ' A new Google account costs nothing, and it may be enough. You must be 18 or older, and it does not work in every country.';

export interface AccountQuestionProps {
  /** The one whose message waits for the answer. */
  conversation?: string;
  /** The choice is stored, and the report knows it. */
  onChosen?: () => void;
  /** Leaves the question without an answer. */
  onBack?: () => void;
}

export function AccountQuestion({ conversation, onChosen, onBack }: AccountQuestionProps) {
  const report = usePrerequisitesReport();
  const choose = useChooseAccount();
  const [none, setNone] = useState(false);

  // Without an answer about the accounts the server decides when one is chosen.
  const offered = report.isPending ? null : report.data?.startAccount?.offered ?? START_ACCOUNTS;
  const pick = (account: StartAccount) => choose.mutate({ account, conversation }, { onSuccess: onChosen });
  const sayNone = (yes: boolean) => {
    choose.reset();
    setNone(yes);
  };
  const failed = choose.isError && <p role="alert">{HOME_VIEW_FAILED}</p>;

  const goBack = none ? () => sayNone(false) : onBack;
  const back = goBack && <button type="button" className={SIMPLE_BUTTON} disabled={choose.isPending} onClick={goBack}>Go back</button>;

  if (none || offered?.length === 0) {
    const google = offered?.includes('google');
    return (
      <>
        <SimpleHeading key="none">You need one of these accounts</SimpleHeading>
        <p>Overdeck cannot make anything without one.{google && NEW_GOOGLE_ACCOUNT}</p>
        <div className="flex flex-wrap items-center gap-2.5">
          {google && <button type="button" className={SIMPLE_PRIMARY_BUTTON} disabled={choose.isPending} onClick={() => pick('google')}>Make a Google account</button>}
          {back}
        </div>
        {failed}
      </>
    );
  }

  const only = offered?.length === 1 ? offered[0] : undefined;
  return (
    <>
      <SimpleHeading key={only ?? 'which'}>{only ? `Do you have a ${ACCOUNT_NAMES[only]} account?` : 'Which account do you have?'}</SimpleHeading>
      {only && <p>Other accounts come later.</p>}
      {offered && (
        <div className="grid gap-2.5">
          {offered.map((account) => (
            <button key={account} type="button" className={SIMPLE_CHOICE} disabled={choose.isPending} onClick={() => pick(account)}>
              <span className="block font-medium">Continue with {ACCOUNT_NAMES[account]}</span>
              <span className="block text-sm text-muted-foreground">{COSTS[account]}</span>
            </button>
          ))}
          <button type="button" className={`${SIMPLE_CHOICE} font-medium`} disabled={choose.isPending} onClick={() => sayNone(true)}>
            {only ? "I don't have one" : 'I have none of these'}
          </button>
        </div>
      )}
      {back && <div>{back}</div>}
      {failed}
    </>
  );
}
