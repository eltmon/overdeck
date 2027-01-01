/**
 * What a conversation that has not started yet waits for (PAN-8169): one line and at most one button.
 * Only the server decides it (`src/lib/overdeck/start-readiness.ts`); every view shows it as it is.
 */
export type StartWaitAction =
  /** `id`: the program's id in the prerequisite catalog, which names its install or its page. */
  | { readonly kind: "tool"; readonly id: string }
  /** `terminal`: the id of a sign-in window the dashboard can open. */
  | { readonly kind: "sign-in"; readonly terminal: string; readonly label: string }
  | { readonly kind: "retry" }
  /** A person has to say which account they have (PAN-8316). */
  | { readonly kind: "account" }
  /** `path`: a settings path, for example `Settings → Providers → OpenRouter`. */
  | { readonly kind: "settings"; readonly path: string }

export interface ConversationStartWait {
  readonly state: "starting" | "working" | "needs-you" | "failed"
  readonly line: string
  readonly action: StartWaitAction | null
}
