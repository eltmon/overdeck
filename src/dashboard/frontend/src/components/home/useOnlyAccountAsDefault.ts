import { useEffect } from 'react';
import { useChooseAccount } from '../../lib/waitingStart';
import type { GetSetUpReport } from './setUpReport';

/**
 * Makes the only account that is signed in the default of new conversations, when nobody chose a default model
 * (PAN-8322). The server says when that holds (`becomesDefault`), and checks it again before it writes. Without it, somebody with only a ChatGPT
 * account reads that the default model needs Claude. A try that failed is made again on the next visit.
 */
export function useOnlyAccountAsDefault(report: GetSetUpReport | undefined): void {
  const { mutate } = useChooseAccount();
  const account = report?.startAccount?.becomesDefault;
  useEffect(() => {
    if (account) mutate({ account, automatic: true });
  }, [account, mutate]);
}
