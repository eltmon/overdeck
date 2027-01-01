/**
 * The account that a first message goes to (PAN-8316). A person who never used Overdeck knows an
 * account, not a program; the server maps one to the other (`src/lib/overdeck/start-account.ts`).
 */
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
}

export function isStartAccount(value: unknown): value is StartAccount {
  return START_ACCOUNTS.some((account) => account === value)
}
