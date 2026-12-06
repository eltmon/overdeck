/** What the Usage page hands the Cost and Tokens view (PAN-6056); its own module so the view does not import the page. */
import type { UsageUrlState } from './useUsageUrlState';
import type { UsageMetric, UsageSpendAnswer } from './usageTypes';

/** What the Cost and Tokens view receives from the page. */
export interface UsageSpendState {
  metric: Exclude<UsageMetric, 'limits'>;
  state: UsageUrlState & { update: (patch: Partial<UsageUrlState>) => void };
  data: UsageSpendAnswer | undefined;
  isLoading: boolean;
  error: Error | null;
  /** Open Model prices, optionally focused on one model. */
  onOpenPrices: (model?: string) => void;
}
