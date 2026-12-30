// What changed in a project since a person was last there (PAN-7685): the answer of
// `GET /api/registered-projects/news`. Counted from what this machine already knows; GitHub is not asked.

export interface NewsPull {
  repository: string
  number: number
  title: string | null
  url: string
  /** When it merged, or for a waiting review when it last changed (ms). */
  at: number | null
}

export interface ProjectNews {
  /** Registry key. */
  key: string
  /** `owner/name` of each GitHub repository of the project. */
  repositories: string[]
  /** PAN-8099: the user cannot push to any of them. Absent (also from an older server) means it is their own. */
  ofOthers?: boolean
  /** The default branch is red and Overdeck leaves it alone, because nobody works there: say nothing about it. */
  quietMain: boolean
  /** The look that the merges are counted from. Null: this person never looked. */
  since: { lookedAtMs: number; seenToMs: number } | null
  /** What a look at this answer stores. */
  seenToMs: number
  /**
   * Null when `since` is. `atLeast`: some merges may be missing, so the count is a lower limit.
   * `knownFromMs`: the list is right, but goes back only to here, not to the look.
   */
  merges: { count: number; atLeast: boolean; knownFromMs: number | null; href: string | null } | null
  /** Open pull requests on which GitHub waits for a review. It does not say from whom. */
  reviews: { count: number; href: string | null }
  /** The repositories of which GitHub's answer is missing. */
  unread: string[]
  /** Only for one project: at most 20 each, newest first. */
  pulls?: { merges: NewsPull[]; reviews: NewsPull[] }
}

export interface ProjectNewsBody {
  /** The server's time of this answer (ms). */
  asOf: number
  projects: ProjectNews[]
}
