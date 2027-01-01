/**
 * A sign-in that runs without a terminal window (PAN-8317): what the pages show of it. The provider's own
 * program signs in, and nothing of its text gets here but the page, and for the way `code` its code.
 */
import type { StartAccount } from "./start-account"

export const SIGN_IN_PROGRAMS = ["claude", "codex", "agy"] as const
export type SignInProgram = (typeof SIGN_IN_PROGRAMS)[number]

/** The program that signs in to an account. */
export const SIGN_IN_PROGRAM_OF: Readonly<Record<StartAccount, SignInProgram>> = { claude: "claude", chatgpt: "codex", google: "agy" }

export function isSignInProgram(value: unknown): value is SignInProgram {
  return SIGN_IN_PROGRAMS.some((program) => program === value)
}

export interface SignInRun {
  /** `asks`: the program may want an answer in its terminal. `ended`: it says that it signed in. */
  readonly state: "open" | "asks" | "ended" | "failed" | "timed-out"
  /** The provider's address cannot be found now. */
  readonly offline: boolean
  /** Only for the ways `code` and `paste`. `code` is null for `paste`: the person brings it from the page. */
  readonly page: { readonly address: string; readonly code: string | null } | null
  /** Only for the way `paste`: a code went to the program. With `failed` it did not work. */
  readonly codeSent: boolean
}

export interface SignInState {
  /**
   * `browser`: the program opens the page. `code`: the page is shown here with a code. `paste`: the page is shown here,
   * and the person types in the code from it. `window`: a terminal window.
   */
  readonly way: "browser" | "code" | "paste" | "window"
  readonly run: SignInRun | null
}

/** What the body of a POST to a sign-in asks for. */
export const SIGN_IN_ACTIONS = ["open", "again", "stop", "window", "code"] as const
export type SignInAction = (typeof SIGN_IN_ACTIONS)[number]

/** The answer to `window`: the terminal that the window attaches to, which also needs the cookie of this answer. */
export interface SignInWindowState extends SignInState {
  readonly sessionName: string
}
