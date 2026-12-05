import { Schema } from "effect"

// ─── Plan usage (PAN-6054) ───────────────────────────────────────────────────
//
// The server's merged view of subscription plan usage: one entry per provider
// (Claude, Codex), each with its accounts (the native login plus CLIProxy pool
// logins) and every allowance window the provider reports. The plan-usage
// service (`src/lib/plan-usage/`) builds it and pushes it as the emit-only
// `plan_usage.changed` read-model event; `GET /api/plan-usage`, `pan usage`
// and the `get_plan_usage` MCP tool return the same object with emails nulled.

/** Window kinds: 5-hour session, weekly, monthly, model-scoped weekly, other named bucket. */
export const PlanUsageWindowKind = Schema.Literals(["session", "weekly", "monthly", "scoped", "pool"])
export type PlanUsageWindowKind = typeof PlanUsageWindowKind.Type

/** One provider-reported allowance window. */
export const PlanUsageWindow = Schema.Struct({
  /** Stable: 'session' | 'weekly' | 'monthly' | 'scoped:<model lowercased>' | 'pool:<key>'. */
  id: Schema.String,
  kind: PlanUsageWindowKind,
  /** "5-hour", "Weekly", "Monthly", "Weekly · Fable". */
  label: Schema.String,
  /** "5h", "Wk", "Mo", "Fable". */
  shortLabel: Schema.String,
  /** 0..100, one decimal kept. */
  usedPercent: Schema.Number,
  /** ISO timestamp. */
  resetsAt: Schema.NullOr(Schema.String),
  windowMinutes: Schema.NullOr(Schema.Number),
  modelScope: Schema.NullOr(Schema.String),
  limitReached: Schema.Boolean,
})
export type PlanUsageWindow = typeof PlanUsageWindow.Type

/** Pay-as-you-go credits beside the plan windows. Amounts are in major units. */
export const PlanUsageCredits = Schema.Struct({
  /** "Usage credits" (Claude) | "Credits" (Codex). */
  title: Schema.String,
  enabled: Schema.Boolean,
  currency: Schema.NullOr(Schema.String),
  used: Schema.NullOr(Schema.Number),
  limit: Schema.NullOr(Schema.Number),
  balance: Schema.NullOr(Schema.Number),
  unlimited: Schema.Boolean,
  percent: Schema.NullOr(Schema.Number),
})
export type PlanUsageCredits = typeof PlanUsageCredits.Type

/** One row of Claude's weekly usage breakdown by surface. */
export const PlanUsageBreakdownRow = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  percentOfLimit: Schema.Number,
})
export type PlanUsageBreakdownRow = typeof PlanUsageBreakdownRow.Type

export const PlanUsageAccountStatus = Schema.Literals(["ok", "fetching", "error", "unavailable", "not_configured"])
export type PlanUsageAccountStatus = typeof PlanUsageAccountStatus.Type

export const PlanUsageSource = Schema.Literals(["oauth", "app-server", "rollout", "statusline", "pool", "fixture"])
export type PlanUsageSource = typeof PlanUsageSource.Type

/** One kind of banked reset (PAN-6058): "Full reset", "5-hour reset", … */
export const PlanUsageResetCreditOption = Schema.Struct({
  /** 'full' | 'session' | 'weekly' | 'scoped' | 'other'. */
  kind: Schema.String,
  label: Schema.String,
  availableCount: Schema.Number,
  /** ISO; the earliest expiry among this option's credits. */
  expiresAt: Schema.NullOr(Schema.String),
})
export type PlanUsageResetCreditOption = typeof PlanUsageResetCreditOption.Type

/** Banked grants that clear rate-limit windows at once (PAN-6058). */
export const PlanUsageResetCredits = Schema.Struct({
  availableCount: Schema.Number,
  nextExpiresAt: Schema.NullOr(Schema.String),
  /** True only for codex:native: Overdeck redeems Codex credits and never Claude's (D-1). */
  redeemable: Schema.Boolean,
  /** ISO time of the reading. */
  checkedAt: Schema.String,
  options: Schema.Array(PlanUsageResetCreditOption),
})
export type PlanUsageResetCredits = typeof PlanUsageResetCredits.Type

/** One signed-in identity at a provider. */
export const PlanUsageAccount = Schema.Struct({
  /** 'claude:native' | 'codex:native' | 'claude:pool:<file>' | 'codex:pool:<file>'. */
  key: Schema.String,
  /** 'claude' | 'codex'. */
  provider: Schema.String,
  /** "Claude Code sign-in" | "Codex sign-in" | pool file name without .json. */
  label: Schema.String,
  /** Null on every HTTP and MCP surface; only the admin read-model carries it. */
  email: Schema.NullOr(Schema.String),
  isNative: Schema.Boolean,
  plan: Schema.NullOr(Schema.String),
  status: PlanUsageAccountStatus,
  /** A fixed short message, never upstream body text. */
  error: Schema.NullOr(Schema.String),
  /** True when the latest attempt failed and a last good reading is shown. */
  stale: Schema.Boolean,
  source: Schema.NullOr(PlanUsageSource),
  checkedAt: Schema.NullOr(Schema.String),
  lastGoodAt: Schema.NullOr(Schema.String),
  windows: Schema.Array(PlanUsageWindow),
  credits: Schema.NullOr(PlanUsageCredits),
  /** Claude seven_day_breakdown rows; [] otherwise. */
  breakdown: Schema.Array(PlanUsageBreakdownRow),
  /** 1 = highest CLIProxy priority within the provider; null for native accounts. */
  routingRank: Schema.NullOr(Schema.Number),
  /** Banked reset credits (PAN-6058); null when the provider reports none or was not asked. */
  resetCredits: Schema.NullOr(PlanUsageResetCredits),
  /** The last read failed with 401/403, or the native login is missing. */
  needsSignIn: Schema.Boolean,
})
export type PlanUsageAccount = typeof PlanUsageAccount.Type

export const PlanUsageProvider = Schema.Struct({
  /** 'claude' | 'codex'. */
  id: Schema.String,
  /** 'Claude' | 'Codex'. */
  name: Schema.String,
  plan: Schema.NullOr(Schema.String),
  planLong: Schema.NullOr(Schema.String),
  manageUsageUrl: Schema.NullOr(Schema.String),
  activeAccountKey: Schema.NullOr(Schema.String),
  /** The pinned account (PAN-6058), masked like activeAccountKey; null = automatic order. */
  preferredAccountKey: Schema.NullOr(Schema.String),
  accounts: Schema.Array(PlanUsageAccount),
})
export type PlanUsageProvider = typeof PlanUsageProvider.Type

export const PlanUsageSnapshot = Schema.Struct({
  generatedAt: Schema.String,
  refreshMinutes: Schema.Number,
  claudePolling: Schema.Boolean,
  providers: Schema.Array(PlanUsageProvider),
})
export type PlanUsageSnapshot = typeof PlanUsageSnapshot.Type
