/**
 * The mark of a workspace that Overdeck made for a private ticket (PAN-8090): which repository its number means.
 *
 * A workspace without one can be older than `issues_repo`, and then the same number is an issue of the code repository.
 * The mark is a file in the workspace, so it goes away with it and cannot be out of date. `issues-repo.ts` imports this
 * module, so it knows no project: callers with a ticket use `markTicketsWorkspace` there.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TicketsMark {
  /** `owner/repo` of the tickets. */
  readonly repository: string;
  /** ISO time. Text of the ticket that is newer can be Overdeck's own report. */
  readonly createdAt: string;
}

const markPath = (workspacePath: string): string => join(workspacePath, '.overdeck', 'tickets-repository');
const sameRepository = (a: string, b: string | null): boolean => a.toLowerCase() === b?.toLowerCase();

export function readTicketsMark(workspacePath: string): TicketsMark | null {
  try {
    const { repository, createdAt } = JSON.parse(readFileSync(markPath(workspacePath), 'utf-8')) as Partial<TicketsMark>;
    return typeof repository === 'string' && typeof createdAt === 'string' ? { repository, createdAt } : null;
  } catch {
    return null; // No mark, or one that says nothing.
  }
}

/** Keeps a mark of the same repository, with its time. */
export function writeTicketsMark(workspacePath: string, repository: string): void {
  if (sameRepository(readTicketsMark(workspacePath)?.repository ?? '', repository)) return;
  mkdirSync(join(workspacePath, '.overdeck'), { recursive: true });
  writeFileSync(markPath(workspacePath), `${JSON.stringify({ repository, createdAt: new Date().toISOString() } satisfies TicketsMark)}\n`, 'utf-8');
}

/** A refused adoption makes a folder that holds only its journal. Nobody worked there, so it is no workspace. */
export function holdsWork(workspacePath: string): boolean {
  return readdirSync(workspacePath).some((name) => name !== '.pan' && name !== '.overdeck')
    || ['.pan/drafts', '.pan/specs', '.overdeck/spec.vbrief.json'].some((plan) => existsSync(join(workspacePath, plan)));
}

/** Whether this folder is a workspace for a ticket of another repository than `repository`, the one of the project now. */
export function isFromBeforeIssuesRepo(workspacePath: string, repository: string | null): boolean {
  if (!existsSync(workspacePath)) return false;
  const mark = readTicketsMark(workspacePath);
  if (mark) return !sameRepository(mark.repository, repository);
  try {
    return holdsWork(workspacePath);
  } catch {
    return true; // A folder that cannot be read may hold work.
  }
}
