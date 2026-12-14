/**
 * The teammate's page at `/team` (PAN-630 D-11, FR-6). `main.tsx` renders it instead of the operator's `App` on
 * that path, with none of the operator boot requests.
 *
 * It first runs `ensureDashboardSession()`, which exchanges a `#pair=<code>` member pairing link for the member
 * cookie, then reads `GET /api/team/me` and, for each shared project, `GET /api/team/projects/:key/work`. It is
 * read-only: no action buttons and no terminal (the shared Work view of PAN-6520 replaces it).
 *
 * States: loading; empty "No shared projects."; denied "This access was revoked. Ask the host for a new link." on a
 * 401 or 403 (or a refused pairing link); unavailable "The host cannot check team access right now." on a 503.
 */
import { useQuery } from '@tanstack/react-query';
// The error class comes from its own module: e2e specs replace wsTransport.ts with a stub that does not export it,
// and main.tsx imports this module on every path.
import { DashboardSessionUnauthorizedError } from '../../lib/dashboardSessionError';
import { ensureDashboardSession } from '../../lib/wsTransport';
import { OwnerBadge } from '../project/team/OwnerBadge';

const MEMBER_PAGE_PATH = '/team';
const MUTED = 'text-[11px] text-muted-foreground';
const DENIED_TEXT = 'This access was revoked. Ask the host for a new link.';
const UNAVAILABLE_TEXT = 'The host cannot check team access right now.';

/** True on the teammate's page, where `main.tsx` mounts `MemberApp` instead of `App`. */
export function isMemberPage(pathname: string): boolean {
  return pathname === MEMBER_PAGE_PATH || pathname === `${MEMBER_PAGE_PATH}/`;
}

type Owner = { kind: 'member'; login: string } | { kind: 'operator'; login: string | null };

interface MeBody {
  principal: { kind: 'member'; login: string; orgId: string } | { kind: 'operator'; login: string | null };
  projects: Array<{ projectKey: string; name: string; role: string }>;
}

interface WorkBody {
  issues: Array<{
    issueId: string;
    title: string;
    state: string;
    owner: Owner | null;
    agents: Array<{ agentId: string; role: string; status: string; owner: Owner }>;
  }>;
}

/** A refused or failed read; `status` is the HTTP status (0 when the session bootstrap failed). */
class MemberRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: 'include' });
  if (!response.ok) throw new MemberRequestError(response.status, `HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function startSession(): Promise<true> {
  try {
    await ensureDashboardSession();
    return true;
  } catch (error) {
    const status = error instanceof DashboardSessionUnauthorizedError ? 401 : (error as { status?: number }).status ?? 0;
    throw new MemberRequestError(status, error instanceof Error ? error.message : String(error));
  }
}

function stateText(error: Error): string {
  const status = error instanceof MemberRequestError ? error.status : 0;
  if (status === 401 || status === 403 || status === 410) return DENIED_TEXT;
  if (status === 503) return UNAVAILABLE_TEXT;
  return error.message;
}

function ProjectWork({ projectKey }: { projectKey: string }) {
  const work = useQuery({ queryKey: ['team-member-work', projectKey], queryFn: () => getJson<WorkBody>(`/api/team/projects/${encodeURIComponent(projectKey)}/work`), retry: false });
  if (work.isPending) return <span className={MUTED}>Loading work…</span>;
  if (work.error) return <span role="alert" className="text-[11px] text-destructive">{stateText(work.error)}</span>;
  if (work.data.issues.length === 0) return <span className={MUTED}>No open work.</span>;
  return (
    <ul className="flex flex-col gap-2" aria-label={`Work in ${projectKey}`}>
      {work.data.issues.map((issue) => (
        <li key={issue.issueId} className="flex flex-col gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[13px] text-foreground">{issue.issueId}</span>
            <span className="text-[13px] text-foreground">{issue.title}</span>
            <span className={MUTED}>{issue.state}</span>
          </div>
          {issue.agents.map((agent) => (
            <div key={agent.agentId} className="flex flex-wrap items-baseline gap-x-2 pl-3">
              <span className={MUTED}>{agent.role}</span>
              <span className={MUTED}>{agent.status}</span>
              <OwnerBadge login={agent.owner.login} />
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

export function MemberApp() {
  const session = useQuery({ queryKey: ['team-member-session'], queryFn: startSession, retry: false, staleTime: Infinity });
  const me = useQuery({ queryKey: ['team-member-me'], queryFn: () => getJson<MeBody>('/api/team/me'), enabled: session.isSuccess, retry: false });
  const error = session.error ?? me.error;

  let body;
  if (error) {
    body = <span role="alert" className="text-[13px] text-foreground">{stateText(error)}</span>;
  } else if (!me.data) {
    body = <span className={MUTED}>Loading your shared projects…</span>;
  } else if (me.data.projects.length === 0) {
    body = <span className="text-[13px] text-foreground">No shared projects.</span>;
  } else {
    body = (
      <ul className="flex flex-col gap-4" aria-label="Shared projects">
        {me.data.projects.map((project) => (
          <li key={project.projectKey} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h2 className="text-[13px] text-foreground">{project.name}</h2>
              <span className={MUTED}>{project.role}</span>
            </div>
            <ProjectWork projectKey={project.projectKey} />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 p-4">
      <h1 className="text-[13px] text-foreground">
        Shared work{me.data?.principal.kind === 'member' ? ` · ${me.data.principal.login}` : ''}
      </h1>
      {body}
    </main>
  );
}
