/**
 * Person credentials (PAN-6046 PRD D-8): a dashboard session in a browser (`root-session`), a paired
 * device (`device`) or a paired phone (`phone`). Saved-password surfaces (the `/api/browser/passwords`
 * routes and the password outputs and inputs of `/ws/browser`) answer only these, never an agent or
 * CLI token (`token`), the internal token, a linked machine or a connector. This keeps agent tokens
 * out; it is not a boundary against an unsandboxed process running as the server's OS user.
 */
import type { DashboardCredential } from './routes/dashboard-auth.js';

/** True for a person's dashboard session: `root-session`, `device` or `phone`. */
export function isPersonCredential(credential: DashboardCredential | null | undefined): boolean {
  return credential?.kind === 'root-session' || credential?.kind === 'device' || credential?.kind === 'phone';
}

/**
 * The key re-auth grace is recorded under (D-9): `root` for the root session, `device:<deviceId>`,
 * `phone:<tokenId>`; null for every credential that is not a person's.
 */
export function credentialKey(credential: DashboardCredential | null | undefined): string | null {
  switch (credential?.kind) {
    case 'root-session':
      return 'root';
    case 'device':
      return `device:${credential.deviceId}`;
    case 'phone':
      return `phone:${credential.tokenId}`;
    default:
      return null;
  }
}
