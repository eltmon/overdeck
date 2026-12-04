import { describe, expect, it } from "vitest"
import {
  currencySymbol,
  formatMoney,
  formatUsd,
  isValidCurrencyCode,
  isValidLocale,
  RATE_MAX_AGE_MS,
  resolveDisplayCurrency,
  USD_DISPLAY,
  type DisplayCurrency,
  type ExchangeRateSnapshot,
} from "../money"

const usdEnUs: DisplayCurrency = { ...USD_DISPLAY, locale: "en-US" }

function eurDisplay(usdRate: number, locale: string): DisplayCurrency {
  return { currency: "EUR", usdRate, locale, requestedCurrency: "EUR", fallbackReason: null, rateDate: "2026-12-03" }
}

function jpyDisplay(usdRate: number, locale: string): DisplayCurrency {
  return { currency: "JPY", usdRate, locale, requestedCurrency: "JPY", fallbackReason: null, rateDate: "2026-12-03" }
}

describe("formatMoney — full mode precision (FR-2)", () => {
  it("formats large amounts with no fraction digits and thousands separators", () => {
    expect(formatMoney(1265287.43, usdEnUs)).toBe("$1,265,287")
  })

  it("formats amounts at or above the minor unit with exactly minor digits", () => {
    expect(formatMoney(12.4, usdEnUs)).toBe("$12.40")
  })

  it("formats sub-minor-unit amounts with two significant digits", () => {
    expect(formatMoney(0.004, usdEnUs)).toBe("$0.004")
    expect(formatMoney(0.0004, usdEnUs)).toBe("$0.0004")
    expect(formatMoney(0.0043, usdEnUs)).toBe("$0.0043")
  })

  it("keeps the sign on negatives", () => {
    expect(formatMoney(-12.4, usdEnUs)).toBe("-$12.40")
  })

  it("formats zero and negative zero identically", () => {
    expect(formatMoney(0, usdEnUs)).toBe("$0.00")
    expect(formatMoney(-0, usdEnUs)).toBe("$0.00")
  })

  it("rounds a value that crosses the 1000 threshold only after rounding", () => {
    expect(formatMoney(999.999, usdEnUs)).toBe("$1,000.00")
  })

  it("returns the empty placeholder for non-finite or missing values", () => {
    expect(formatMoney(null, usdEnUs)).toBe("—")
    expect(formatMoney(undefined, usdEnUs)).toBe("—")
    expect(formatMoney(NaN, usdEnUs)).toBe("—")
    expect(formatMoney(Infinity, usdEnUs)).toBe("—")
    expect(formatMoney(-Infinity, usdEnUs)).toBe("—")
  })

  it("uses options.empty for non-finite or missing values when given", () => {
    expect(formatMoney(null, usdEnUs, { empty: "n/a" })).toBe("n/a")
  })
})

describe("formatMoney — compact and price modes (FR-3)", () => {
  it("compact mode abbreviates amounts at or above 1000", () => {
    expect(formatMoney(1265287.43, usdEnUs, { mode: "compact" })).toBe("$1.27M")
  })

  it("compact mode falls back to full-mode rules below 1000", () => {
    expect(formatMoney(12.4, usdEnUs, { mode: "compact" })).toBe("$12.40")
  })

  it("price mode allows two extra fraction digits between the minor unit and 1000", () => {
    expect(formatMoney(0.075, usdEnUs, { mode: "price" })).toBe("$0.075")
    expect(formatMoney(3, usdEnUs, { mode: "price" })).toBe("$3.00")
    expect(formatMoney(0.3, usdEnUs, { mode: "price" })).toBe("$0.30")
  })
})

describe("formatMoney — converted currencies", () => {
  it("formats EUR at de-DE, including the sub-1000 threshold edge", () => {
    const eur = eurDisplay(0.92362, "de-DE")
    expect(formatMoney(12.4, eur)).toBe("11,45 €")
    expect(formatMoney(1000, eur)).toBe("923,62 €")
    expect(formatMoney(2000, eur)).toBe("1.847 €")
  })

  it("formats JPY (0 minor digits) at en-US", () => {
    expect(formatMoney(12.4, jpyDisplay(160.35, "en-US"))).toBe("¥1,988")
  })
})

describe("formatMoney — fallback labelling (FR-4)", () => {
  it("shows the USD code when the display fell back from a non-USD request", () => {
    const fallback: DisplayCurrency = {
      currency: "USD",
      usdRate: 1,
      locale: "en-US",
      requestedCurrency: "EUR",
      fallbackReason: "no-rate",
      rateDate: null,
    }
    expect(formatMoney(12.4, fallback)).toBe("USD 12.40")
  })

  it("never shows the USD code when the display is configured to USD", () => {
    expect(formatMoney(12.4, usdEnUs)).toBe("$12.40")
  })
})

describe("formatUsd", () => {
  it("is pinned to en-US/USD regardless of ambient display", () => {
    expect(formatUsd(1265287.43)).toBe("$1,265,287")
    expect(formatUsd(12.4)).toBe("$12.40")
  })
})

describe("currencySymbol", () => {
  it("returns the symbol Intl renders for the display", () => {
    expect(currencySymbol(usdEnUs)).toBe("$")
    expect(currencySymbol(eurDisplay(0.92362, "de-DE"))).toBe("€")
  })
})

describe("isValidCurrencyCode", () => {
  it("accepts a real three-letter upper-case code", () => {
    expect(isValidCurrencyCode("EUR")).toBe(true)
  })

  it("rejects a lower-case code (callers upper-case before calling)", () => {
    expect(isValidCurrencyCode("eur")).toBe(false)
    expect(isValidCurrencyCode("EUR".toLowerCase().toUpperCase())).toBe(true)
  })

  it("rejects an unsupported three-letter code and a four-letter code", () => {
    expect(isValidCurrencyCode("XYZ")).toBe(false)
    expect(isValidCurrencyCode("EURO")).toBe(false)
  })
})

describe("isValidLocale", () => {
  it("accepts a well-formed, supported locale", () => {
    expect(isValidLocale("de-DE")).toBe(true)
  })

  it("rejects malformed or empty locale strings without throwing", () => {
    expect(isValidLocale("")).toBe(false)
    expect(isValidLocale("not a locale")).toBe(false)
  })
})

describe("resolveDisplayCurrency", () => {
  const now = new Date("2026-12-04T00:00:00.000Z")
  const freshSnapshot: ExchangeRateSnapshot = {
    base: "USD",
    date: "2026-12-03",
    fetchedAt: "2026-12-03T12:00:00.000Z",
    rates: { EUR: 0.92362, JPY: 160.35 },
  }

  it("resolves USD with no conversion", () => {
    expect(resolveDisplayCurrency({ currency: "USD", locale: "en-US" }, freshSnapshot, now)).toEqual({
      ...USD_DISPLAY,
      locale: "en-US",
      requestedCurrency: "USD",
    })
  })

  it("defaults an unset currency to USD", () => {
    expect(resolveDisplayCurrency({}, freshSnapshot, now)).toEqual({ ...USD_DISPLAY, locale: undefined })
  })

  it("falls back on an invalid currency code", () => {
    expect(resolveDisplayCurrency({ currency: "EURO" }, freshSnapshot, now)).toMatchObject({
      currency: "USD",
      usdRate: 1,
      requestedCurrency: "EURO",
      fallbackReason: "invalid-currency",
    })
  })

  it("falls back when there is no rate snapshot", () => {
    expect(resolveDisplayCurrency({ currency: "EUR" }, null, now)).toMatchObject({
      currency: "USD",
      usdRate: 1,
      requestedCurrency: "EUR",
      fallbackReason: "no-rate",
    })
  })

  it("falls back on a snapshot older than RATE_MAX_AGE_MS", () => {
    const eightDaysBefore = new Date(now.getTime() - RATE_MAX_AGE_MS - 24 * 60 * 60 * 1000)
    const staleSnapshot: ExchangeRateSnapshot = { ...freshSnapshot, fetchedAt: eightDaysBefore.toISOString() }
    expect(resolveDisplayCurrency({ currency: "EUR" }, staleSnapshot, now)).toMatchObject({
      currency: "USD",
      usdRate: 1,
      requestedCurrency: "EUR",
      fallbackReason: "stale-rate",
    })
  })

  it("falls back when the requested currency has no rate in the snapshot", () => {
    expect(resolveDisplayCurrency({ currency: "GBP" }, freshSnapshot, now)).toMatchObject({
      currency: "USD",
      usdRate: 1,
      requestedCurrency: "GBP",
      fallbackReason: "unsupported-currency",
    })
  })

  it("resolves a good rate with no fallback", () => {
    expect(resolveDisplayCurrency({ currency: "eur", locale: "de-DE" }, freshSnapshot, now)).toEqual({
      currency: "EUR",
      usdRate: 0.92362,
      locale: "de-DE",
      requestedCurrency: "EUR",
      fallbackReason: null,
      rateDate: "2026-12-03",
    })
  })

  it("ignores an invalid locale and resolves to automatic", () => {
    expect(resolveDisplayCurrency({ currency: "USD", locale: "not a locale" }, freshSnapshot, now)).toEqual({
      ...USD_DISPLAY,
      locale: undefined,
      requestedCurrency: "USD",
    })
  })

  it("treats an empty locale as automatic", () => {
    expect(resolveDisplayCurrency({ currency: "USD", locale: "" }, freshSnapshot, now)).toEqual({
      ...USD_DISPLAY,
      locale: undefined,
      requestedCurrency: "USD",
    })
  })
})
