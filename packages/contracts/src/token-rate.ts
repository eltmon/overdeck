import { Schema } from "effect"

export const TOKEN_RATE_RING_MINUTES = 60
export const TOKEN_RATE_GRAPH_MINUTES = 30
export const TOKEN_RATE_AVERAGE_MINUTES = 5

/** Token use per minute (PAN-7208). Sent complete, once a minute; the receiver replaces the old one. */
export const TokenRateSnapshot = Schema.Struct({
  /** Start of the newest full minute, ISO, server clock. */
  lastMinute: Schema.String,
  /** Output tokens of the last 30 full minutes, oldest first. */
  outputByMinute: Schema.Array(Schema.Number),
  /** Per minute, averaged over the last 5 full minutes. */
  average: Schema.Struct({
    output: Schema.Number,
    input: Schema.Number,
    cacheWrite: Schema.Number,
    cacheRead: Schema.Number,
    requests: Schema.Number,
  }),
  /** Output per minute by session id, same window, highest first, only above zero, at most 200. */
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String, output: Schema.Number })),
  /** Output per minute by provider, same window, highest first, only above zero. */
  providers: Schema.Array(Schema.Struct({ provider: Schema.String, output: Schema.Number })),
  /** Ledger cost of the last 60 full minutes, at API prices. */
  costUsdLastHour: Schema.Number,
})
export type TokenRateSnapshot = typeof TokenRateSnapshot.Type
