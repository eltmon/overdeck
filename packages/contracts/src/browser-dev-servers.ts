/**
 * Dev-server discovery on the wire (PAN-6047, PRD §5.1): the answer of
 * `GET /api/browser/dev-servers` and the input of `POST /api/browser/dev-servers/stop`.
 */
import { Schema } from "effect"

import { BROWSER_URL_MAX_LENGTH, BrowserTabOwner } from "./browser"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Url = NonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))

/** A linked machine a dev server runs on. */
export const BrowserDevServerMachine = Schema.Struct({ environmentId: NonEmptyString, label: Schema.String })
export type BrowserDevServerMachine = typeof BrowserDevServerMachine.Type

export const BROWSER_DEV_SERVER_STATUSES = ["running", "stopped"] as const
export const BROWSER_DEV_SERVER_SOURCES = ["discovered", "configured", "workspace"] as const

export const BrowserDevServer = Schema.Struct({
  /** Service or process name, e.g. "vite". */
  label: Schema.String,
  /** `http://localhost:<port>/` on its machine. */
  url: Url,
  port: Schema.Int,
  status: Schema.Literals(BROWSER_DEV_SERVER_STATUSES),
  source: Schema.Literals(BROWSER_DEV_SERVER_SOURCES),
  owner: Schema.NullOr(BrowserTabOwner),
  /** null: this machine. */
  machine: Schema.NullOr(BrowserDevServerMachine),
  pid: Schema.NullOr(Schema.Int),
  processName: Schema.NullOr(Schema.String),
  /** Discovered, has a pid, and its port was not refused at list time. */
  stoppable: Schema.Boolean,
  /** The readable `*.localhost` name of the server (WI-7). */
  labelUrl: Schema.optional(Url),
})
export type BrowserDevServer = typeof BrowserDevServer.Type

export const BROWSER_DEV_SERVER_DISCOVERY = ["on", "off", "unsupported"] as const

export const BrowserDevServerList = Schema.Struct({
  servers: Schema.Array(BrowserDevServer),
  discovery: Schema.Literals(BROWSER_DEV_SERVER_DISCOVERY),
  /** Why discovery is off or unsupported. */
  message: Schema.optional(Schema.String),
  /** Linked machines that did not answer (WI-17). */
  unreachable: Schema.Array(BrowserDevServerMachine),
})
export type BrowserDevServerList = typeof BrowserDevServerList.Type

export const BrowserStopDevServerInput = Schema.Struct({
  pid: PositiveInt,
  port: Schema.Int,
  environmentId: Schema.optional(NonEmptyString),
})
export type BrowserStopDevServerInput = typeof BrowserStopDevServerInput.Type

export const BROWSER_STOP_DEV_SERVER_ERRORS = ["not-found", "shared-group", "unsupported", "signal-failed"] as const
export type BrowserStopDevServerError = (typeof BROWSER_STOP_DEV_SERVER_ERRORS)[number]
