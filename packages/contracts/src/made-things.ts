/** What a person has made in the simple view (PAN-8320): the list that Home shows from the next day on. */
import type { ThingKind } from "./thing-result"

export interface MadeThing {
  /** The conversation that a click opens. */
  readonly conversation: string
  /** The page's title, or the folder's name. */
  readonly name: string
  readonly kind: ThingKind
  /** When the person asked for it (ISO time). */
  readonly startedAt: string
  readonly hasPage: boolean
  /** A turn runs. */
  readonly working: boolean
  /** As in the conversation list; `useWaitingQuestion` needs it. */
  readonly needsTerminal: boolean
  /** The version of the stored picture, or null. */
  readonly picture: string | null
  /** A newer picture is on its way. */
  readonly pictureComes: boolean
}

/** `GET /api/things`, newest first. It carries no path. */
export interface MadeThings {
  readonly things: readonly MadeThing[]
  /** The caller sits at the computer that Overdeck runs on. */
  readonly here: boolean
}
