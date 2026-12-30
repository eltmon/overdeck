/** The project registry behind the shared `['registered-projects']` query (`GET /api/registered-projects`). */
import { fetchWithTimeout } from './apiFetch';

export interface RegisteredProject {
  key: string;
  name?: string;
  path: string;
  /** Every issue prefix of the project, upper-case (PAN-6887). */
  issuePrefixes?: string[];
  /** `owner/repo` on GitHub. */
  githubRepo?: string | null;
  /** `owner/repo` of the tickets when they are not in `githubRepo`, `''` when that setting is wrong, else null (PAN-8020). */
  issuesRepo?: string | null;
  /** The tracker that its issues are read from, null when it cannot be told. */
  tracker?: string | null;
  /** The project never leaves this computer (`push_policy: never`, PAN-8021). Present only when true. */
  staysLocal?: boolean;
}

export async function fetchRegisteredProjects(): Promise<RegisteredProject[]> {
  // Bounded: every reader of the query joins this read, so a hung one would hold them all (PAN-3527).
  const res = await fetchWithTimeout('/api/registered-projects');
  if (!res.ok) throw new Error('Failed to fetch registered projects');
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('Invalid registered projects response');
  return data;
}
