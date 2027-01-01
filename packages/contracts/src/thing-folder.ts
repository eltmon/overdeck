/**
 * A thing is what a person makes from the first screen, and it has a folder of its own (PAN-8318):
 * `<home>/Overdeck/<name>`, or `<home>/Overdeck things[ n]/<name>` where "Overdeck" is already something else.
 * The page and the server read it from the path; nothing stores it. No Node imports: the browser loads this.
 */

export interface ThingPlace {
  /** The parent's own name, such as "Overdeck things". */
  readonly parent: string
  readonly name: string
}

const THING_PATH = /^.*[/\\](Overdeck|Overdeck things(?: (?:[2-9]|[1-9]\d+))?)[/\\]([^/\\]+)$/

/** The thing a conversation belongs to, or null. A conversation of a project never is a thing. */
export function thingOf(row: { readonly cwd?: string | null; readonly projectKey?: string | null }): ThingPlace | null {
  if (row.projectKey) return null
  const match = THING_PATH.exec(row.cwd ?? "")
  if (!match) return null
  const [, parent = "", name = ""] = match
  return name === "." || name === ".." ? null : { parent, name }
}
