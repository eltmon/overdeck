// Shared money formatter (PAN-6010). Costs are stored and computed in USD;
// a `DisplayCurrency` only changes how an amount is shown. The CLI, the
// dashboard server and the dashboard frontend all import this from
// `@overdeck/contracts`, the one package both sides share.

export type DisplayFallbackReason = "no-rate" | "stale-rate" | "unsupported-currency" | "invalid-currency"

export interface DisplayCurrency {
  readonly currency: string // ISO code to format in ('USD' on fallback)
  readonly usdRate: number // multiply USD by this (1 on fallback)
  readonly locale?: string // undefined → runtime default locale
  readonly requestedCurrency: string // the configured code, upper-cased ('USD' default)
  readonly fallbackReason: DisplayFallbackReason | null
  readonly rateDate: string | null // ECB date of the rate used, e.g. '2026-12-03'
}

export interface ExchangeRateSnapshot {
  readonly base: "USD"
  readonly date: string // ECB date from the response
  readonly fetchedAt: string // ISO time this machine fetched it
  readonly rates: Readonly<Record<string, number>>
}

/** GET /api/costs/display-currency body. */
export interface DisplayCurrencyResponse extends DisplayCurrency {
  readonly configuredLocale: string | null // display.locale, null when automatic or invalid
  readonly localeInvalid: boolean // display.locale was set but Intl rejected it
  readonly fetchedAt: string | null
}

export const USD_DISPLAY: DisplayCurrency = {
  currency: "USD",
  usdRate: 1,
  requestedCurrency: "USD",
  fallbackReason: null,
  rateDate: null,
}

export const RATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export type MoneyMode = "full" | "compact" | "price"

export interface FormatMoneyOptions {
  readonly mode?: MoneyMode
  readonly empty?: string
}

/** Resolves a configured currency/locale against a rate snapshot, in fallback-priority order. */
export function resolveDisplayCurrency(
  input: { currency?: string | null; locale?: string | null },
  snapshot: ExchangeRateSnapshot | null,
  now: Date,
): DisplayCurrency {
  const requestedCurrency = (input.currency ?? "USD").toUpperCase() || "USD"
  const locale = input.locale && isValidLocale(input.locale) ? input.locale : undefined

  if (!isValidCurrencyCode(requestedCurrency)) {
    return { currency: "USD", usdRate: 1, locale, requestedCurrency, fallbackReason: "invalid-currency", rateDate: null }
  }
  if (requestedCurrency === "USD") {
    return { ...USD_DISPLAY, locale, requestedCurrency: "USD" }
  }
  if (snapshot === null) {
    return { currency: "USD", usdRate: 1, locale, requestedCurrency, fallbackReason: "no-rate", rateDate: null }
  }
  if (now.getTime() - new Date(snapshot.fetchedAt).getTime() > RATE_MAX_AGE_MS) {
    return { currency: "USD", usdRate: 1, locale, requestedCurrency, fallbackReason: "stale-rate", rateDate: null }
  }
  const rate = snapshot.rates[requestedCurrency]
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
    return { currency: "USD", usdRate: 1, locale, requestedCurrency, fallbackReason: "unsupported-currency", rateDate: null }
  }
  return { currency: requestedCurrency, usdRate: rate, locale, requestedCurrency, fallbackReason: null, rateDate: snapshot.date }
}

function minorDigits(currency: string): number {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
}

function buildFormatOptions(display: DisplayCurrency, mode: MoneyMode, v: number): Intl.NumberFormatOptions {
  const minor = minorDigits(display.currency)
  const minorUnit = Math.pow(10, -minor)
  const absV = Math.abs(v)
  const showCode = display.fallbackReason !== null && display.requestedCurrency !== "USD"
  const base: Intl.NumberFormatOptions = { style: "currency", currency: display.currency }
  if (showCode) base.currencyDisplay = "code"

  if (v === 0) {
    return { ...base, minimumFractionDigits: minor, maximumFractionDigits: minor }
  }
  if (mode === "compact" && absV >= 1000) {
    return { ...base, notation: "compact", maximumFractionDigits: 2 }
  }
  if (absV >= 1000) {
    return { ...base, minimumFractionDigits: 0, maximumFractionDigits: 0 }
  }
  if (absV >= minorUnit) {
    if (mode === "price") {
      return { ...base, minimumFractionDigits: minor, maximumFractionDigits: minor + 2 }
    }
    return { ...base, minimumFractionDigits: minor, maximumFractionDigits: minor }
  }
  return { ...base, maximumSignificantDigits: 2 }
}

/** Formats a USD amount for display, converting through `display` and applying `options.mode`. */
export function formatMoney(usd: number | null | undefined, display?: DisplayCurrency, options?: FormatMoneyOptions): string {
  if (typeof usd !== "number" || !Number.isFinite(usd)) {
    return options?.empty ?? "—"
  }
  const d = display ?? USD_DISPLAY
  const mode = options?.mode ?? "full"
  const rawV = usd * d.usdRate
  const v = rawV === 0 ? 0 : rawV // avoid Intl rendering a bare -0 as a negative sign
  return new Intl.NumberFormat(d.locale, buildFormatOptions(d, mode, v)).format(v)
}

/** Fixed `en-US`/USD, no conversion — for strings that are logged, persisted, or sent to agents. */
export function formatUsd(usd: number | null | undefined, options?: FormatMoneyOptions): string {
  return formatMoney(usd, { ...USD_DISPLAY, locale: "en-US" }, options)
}

/** The currency symbol/code Intl would render for `display` (e.g. '$' for USD en-US). */
export function currencySymbol(display?: DisplayCurrency): string {
  const d = display ?? USD_DISPLAY
  const parts = new Intl.NumberFormat(d.locale, { style: "currency", currency: d.currency }).formatToParts(0)
  return parts.find((part) => part.type === "currency")?.value ?? d.currency
}

export function isValidCurrencyCode(code: string): boolean {
  return /^[A-Z]{3}$/.test(code) && Intl.supportedValuesOf("currency").includes(code)
}

export function isValidLocale(locale: string): boolean {
  try {
    return Intl.NumberFormat.supportedLocalesOf(locale).length > 0
  } catch {
    return false
  }
}
