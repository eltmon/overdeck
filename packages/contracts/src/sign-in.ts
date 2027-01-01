/**
 * A sign-in that runs without a terminal window (PAN-8317): what the pages show of it. The provider's own
 * program signs in, and nothing of its text gets here but the page and the code of the way `code`.
 */
export const SIGN_IN_PROGRAMS = ["claude", "codex", "agy"] as const
export type SignInProgram = (typeof SIGN_IN_PROGRAMS)[number]

export function isSignInProgram(value: unknown): value is SignInProgram {
  return SIGN_IN_PROGRAMS.some((program) => program === value)
}

export interface SignInRun {
  /** `asks`: the program may want an answer in its terminal. `ended`: it says that it signed in. */
  readonly state: "open" | "asks" | "ended" | "failed" | "timed-out"
  /** The provider's address cannot be found now. */
  readonly offline: boolean
  /** Only for the way `code`. */
  readonly page: { readonly address: string; readonly code: string } | null
}

export interface SignInState {
  /** `browser`: the program opens the page. `code`: the page is shown here with a code. `window`: a terminal window. */
  readonly way: "browser" | "code" | "window"
  readonly run: SignInRun | null
}

/** What the body of a POST to a sign-in asks for. */
export const SIGN_IN_ACTIONS = ["open", "again", "stop", "window"] as const
export type SignInAction = (typeof SIGN_IN_ACTIONS)[number]
