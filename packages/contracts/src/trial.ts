/** The trial of the first day, as `GET /api/trial` tells it (PAN-8467). */

/** At most five names of each kind; `total` counts all of them. */
export interface TrialMade {
  /** The titles of the conversations. */
  conversations: { names: string[]; total: number };
  /** What lies at the top of the trial's home folder. */
  files: { names: string[]; total: number };
}

export type TrialState =
  /** This Overdeck opens no trial: another system, a peer, or a container. */
  | { kind: 'unavailable' }
  | { kind: 'none' }
  | { kind: 'starting' }
  /** `url` is `http://127.0.0.1:<port>`. */
  | { kind: 'running'; url: string }
  /** It was kept, or a crash left it. */
  | { kind: 'left'; made: TrialMade }
  /** "End the trial" was pressed: ask now whether to delete or to keep it. */
  | { kind: 'ended'; made: TrialMade }
  /** This Overdeck is the trial. `parentUrl` is the page that started it. */
  | { kind: 'inside'; parentUrl: string };
