import { useId } from 'react';
import { useDisplayCurrencyStore } from '../../../lib/displayCurrency';
import { type SettingsConfig } from '../types';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

/** PRD WI-9: the always-offered codes; the configured one is added if it is not already here. */
const CURRENCY_CODES = [
  'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'CNY', 'INR', 'BRL',
  'MXN', 'SEK', 'NOK', 'DKK', 'PLN', 'NZD', 'SGD', 'HKD', 'KRW', 'ZAR',
];

interface CurrencySectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

/** PAN-6010: the currency and locale costs display in. Costs stay stored and computed in USD. */
export function CurrencySection({ formData, onSettingsChange }: CurrencySectionProps) {
  const fieldId = useId();
  const response = useDisplayCurrencyStore((state) => state.response);
  const currency = (formData.display?.currency ?? 'USD').toUpperCase();
  const locale = formData.display?.locale ?? '';
  const codes = CURRENCY_CODES.includes(currency) ? CURRENCY_CODES : [...CURRENCY_CODES, currency];

  const statusLine = response === null
    ? null
    : response.requestedCurrency === 'USD'
      ? 'Amounts show in USD; no conversion.'
      : response.fallbackReason !== null
        ? `No exchange rate available (${response.fallbackReason}); amounts show in USD.`
        : `1 USD = ${response.usdRate.toFixed(4)} ${response.currency} · ECB rate of ${response.rateDate}`;

  return (
    <section {...settingsPlaceProps('currency')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">{settingsPlaceLabel('currency')}</h2>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-display-currency`} className="text-sm font-medium text-foreground">Display currency</label>
            <p className="text-xs text-muted-foreground mt-0.5">Costs are stored and computed in USD; this only changes how they are shown.</p>
          </div>
          <select
            id={`${fieldId}-display-currency`}
            value={currency}
            onChange={(e) => onSettingsChange({ ...formData, display: { ...formData.display, currency: e.target.value } })}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
          >
            {codes.map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <label htmlFor={`${fieldId}-locale`} className="text-sm font-medium text-foreground">Locale</label>
            <p className="text-xs text-muted-foreground mt-0.5">Number separators and symbol placement. Leave empty to use the browser's locale.</p>
          </div>
          <input
            id={`${fieldId}-locale`}
            type="text"
            value={locale}
            placeholder="Automatic (browser locale)"
            onChange={(e) => onSettingsChange({ ...formData, display: { ...formData.display, locale: e.target.value } }, { debounce: true })}
            className="bg-background border border-border rounded-md px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary max-w-[200px]"
          />
        </div>

        {statusLine && <p className="text-xs text-muted-foreground px-4">{statusLine}</p>}
        {response?.localeInvalid && (
          <p className="text-xs text-muted-foreground px-4">Locale not recognized; using the browser locale.</p>
        )}
      </div>
    </section>
  );
}
