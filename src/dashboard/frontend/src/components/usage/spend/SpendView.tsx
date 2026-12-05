import type { UsageSpendState } from '../UsagePage';

/** PAN-6056 WI-19 fills in the Cost and Tokens view; until then the page shows this placeholder. */
export function SpendView({ metric }: UsageSpendState) {
  return <div data-testid="usage-spend-view" className="text-sm text-muted-foreground">{metric === 'cost' ? 'Cost' : 'Tokens'}</div>;
}
