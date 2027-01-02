/**
 * The result of a thing (PAN-8319): the `index.html` at the top of its folder, as the simple view shows it
 * beside the conversation. No Node imports: the browser loads this.
 */

export type ThingKind = "game" | "page" | "unknown"

const PAGE = /\b(web ?page|web ?site|page|site)\b/i
const GAME = /\bgame\b/i

/** What a thing is: by the folder's name, which is made of the person's words, and then by the page's title. */
export function thingKind(name: string, title: string | null = null): ThingKind {
  for (const words of [name, title ?? ""]) {
    if (PAGE.test(words)) return "page"
    if (GAME.test(words)) return "game"
  }
  return "unknown"
}

export interface ThingResultPage {
  /** The page's own title, or the folder's name. */
  readonly title: string
  /** Another text whenever a file of the thing has changed. */
  readonly version: string
  /** When the newest file changed (ISO time). */
  readonly changedAt: string
}

/** `GET /api/conversations/:name/result`. It carries no path. */
export interface ThingResult {
  /** The name of the folder. */
  readonly name: string
  readonly kind: ThingKind
  /** Null when the thing has no page. */
  readonly page: ThingResultPage | null
  /**
   * `ready`: `POST …/result/tab` shows the page. `getting`: Overdeck still downloads its viewer.
   * `cannot`: the viewer does not run on this computer. Without `ready` nothing may ask for a tab.
   */
  readonly viewer: "ready" | "getting" | "cannot"
  /** The caller sits at the computer that Overdeck runs on. */
  readonly here: boolean
  /** `POST …/result/open` would open the page in the person's own browser. */
  readonly opens: boolean
  /** The AI's last turn has ended, and no turn runs. */
  readonly ended: boolean
}
