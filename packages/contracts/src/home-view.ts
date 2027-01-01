/**
 * What Home shows (PAN-8315): `simple` asks one thing, "What would you like to make?", and
 * `everything` is the full Overdeck. The server decides it for all pages (`src/lib/overdeck/home-view.ts`).
 */
export type HomeView = "simple" | "everything"

/** The body of `GET` and `PUT /api/home-view`, and the `homeView` part of the page status. */
export interface HomeViewState {
  readonly view: HomeView
  /** What a person chose, and when (server time, ISO-8601). Null: nobody chose, so the facts decide. */
  readonly choice: { readonly view: HomeView; readonly at: string } | null
  /** An AI has answered in a conversation. */
  readonly answered: boolean
  /** It has been a while: Home asks whether to start simple (PAN-8326). An older server leaves it out. */
  readonly offerSimple: boolean
}

export function isHomeView(value: unknown): value is HomeView {
  return value === "simple" || value === "everything"
}
