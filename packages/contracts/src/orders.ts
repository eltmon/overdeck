import { Schema } from "effect"

export const OrderBookLane = Schema.Literals(["A", "B"])
export type OrderBookLane = typeof OrderBookLane.Type

export const OrderBookStatus = Schema.Literals([
  "draft",
  "ready",
  "running",
  "drained",
  "complete",
])
export type OrderBookStatus = typeof OrderBookStatus.Type

export const OrderBookPosture = Schema.Literals(["open", "drain"])
export type OrderBookPosture = typeof OrderBookPosture.Type

/**
 * PAN-6944: a book item or xBRIEF task waits until `project` publishes git tag `tag` (exact name)
 * on a commit that contains the merge of `issue`. Evidence is read by `src/lib/orders/release-prereqs.ts`.
 */
export interface ReleasePrereq {
  project: string
  issue: string
  tag: string
}

export const ReleasePrereq = Schema.Struct({
  project: Schema.String,
  issue: Schema.String,
  tag: Schema.String,
})

export interface OrderBookItem {
  issue: string
  lane: OrderBookLane
  order: number
  prereqs: ReadonlyArray<string>
  /** PAN-6944: extra registered project keys attached to the issue at pickup (home excluded). */
  memberProjects?: ReadonlyArray<string> | undefined
  /** PAN-6944: release tags that must exist before the book picks the issue up. */
  releasePrereqs?: ReadonlyArray<ReleasePrereq> | undefined
  reVerify: boolean
  planAtPickup?: boolean | undefined
  addedAt: string
  addedBy: string
}

export const OrderBookItem = Schema.Struct({
  issue: Schema.String,
  lane: OrderBookLane,
  order: Schema.Number,
  prereqs: Schema.Array(Schema.String),
  memberProjects: Schema.optional(Schema.Array(Schema.String)),
  releasePrereqs: Schema.optional(Schema.Array(ReleasePrereq)),
  reVerify: Schema.Boolean,
  planAtPickup: Schema.optional(Schema.Boolean),
  addedAt: Schema.String,
  addedBy: Schema.String,
})

/** PAN-6517: the book's hard budget; validated by `parseBookBudget` in cloister/factory-limits.ts. */
export interface OrderBookBudget {
  max_usd?: number | undefined
  max_minutes?: number | undefined
  max_retries?: number | undefined
}

export const OrderBookBudget = Schema.Struct({
  max_usd: Schema.optional(Schema.Number),
  max_minutes: Schema.optional(Schema.Number),
  max_retries: Schema.optional(Schema.Number),
})

export interface OrderBookSettings {
  laneAConcurrency: number
  briefOverlay?: string | undefined
  posture: OrderBookPosture
  postureSetAt?: string | undefined
  postureSetBy?: string | undefined
  postureReason?: string | undefined
  budget?: OrderBookBudget | undefined
}

export const OrderBookSettings = Schema.Struct({
  laneAConcurrency: Schema.Number,
  briefOverlay: Schema.optional(Schema.String),
  posture: OrderBookPosture,
  postureSetAt: Schema.optional(Schema.String),
  postureSetBy: Schema.optional(Schema.String),
  postureReason: Schema.optional(Schema.String),
  budget: Schema.optional(OrderBookBudget),
})

export interface OrderBook {
  id: string
  name: string
  status: OrderBookStatus
  settings: OrderBookSettings
  items: ReadonlyArray<OrderBookItem>
  runId?: string | undefined
  createdAt: string
  updatedAt: string
}

export const OrderBook = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: OrderBookStatus,
  settings: OrderBookSettings,
  items: Schema.Array(OrderBookItem),
  runId: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
})

export interface OrderBookIndexEntry {
  id: string
  name: string
  status: OrderBookStatus
  runId?: string | undefined
  updatedAt: string
}

export const OrderBookIndexEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: OrderBookStatus,
  runId: Schema.optional(Schema.String),
  updatedAt: Schema.String,
})
