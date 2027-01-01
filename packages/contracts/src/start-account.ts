/**
 * The account that a first message goes to (PAN-8316). A person who never used Overdeck knows an
 * account, not a program; the server maps one to the other (`src/lib/overdeck/start-account.ts`).
 */
import type { ConversationStartWait } from "./start-wait"

export const START_ACCOUNTS = ["claude", "chatgpt", "google"] as const
export type StartAccount = (typeof START_ACCOUNTS)[number]

/** `startAccount` of `GET /api/prerequisites`: where a message that is sent now would go. */
export interface StartAccountReport {
  /** Null while Overdeck has to ask, and for a default program that is none of the three. */
  readonly account: StartAccount | null
  readonly signedIn: boolean
  /** Nobody is signed in and nothing was chosen, so the next message asks first. */
  readonly asks: boolean
  /** The accounts whose program is here, or can be installed here. */
  readonly offered: readonly StartAccount[]
  /**
   * The only account that is signed in, while nobody chose a default model and the built-in one belongs to
   * another account (PAN-8322). Home then makes it the default.
   */
  readonly becomesDefault?: StartAccount
}

export function isStartAccount(value: unknown): value is StartAccount {
  return START_ACCOUNTS.some((account) => account === value)
}

/** The message that waits on the first screen (PAN-8316). */
export interface WaitingStart {
  /** The conversation that holds it. */
  readonly name: string
  readonly text: string
  readonly wait: ConversationStartWait
  /** The account of the program it goes to now. Null: a program that is none of the three. */
  readonly account: StartAccount | null
  /** False once the message may have gone out. */
  readonly canChangeAccount: boolean
}

/** The body of `GET /api/waiting-start`, and the `waitingStart` part of the page status. */
export interface WaitingStartState {
  readonly waiting: WaitingStart | null
}

/** The answer of `POST /api/start-account`. `model`: the model of new conversations now. */
export interface StartAccountChoice extends WaitingStartState {
  readonly model: string
}
