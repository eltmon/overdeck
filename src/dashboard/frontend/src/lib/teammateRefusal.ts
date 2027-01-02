/**
 * PAN-8446: what a teammate reads where the server refuses them a route. The desktop and the phone
 * show the same sentence, and the version poll counts this refusal as an answer of the server.
 */
export const NO_ACCESS = 'You have no access to this page. Ask the person who runs this Overdeck.';

/** True only for the refusal of the team member fence; every other 403 is a failure of its own. */
export function isTeammateRefusal(status: number, body: unknown): boolean {
  return status === 403 && (body as { code?: unknown } | null)?.code === 'team-route-not-shared';
}

export class TeammateRefusedError extends Error {
  constructor() {
    super(NO_ACCESS);
  }
}
