/**
 * PAN-6898 — the one rule for commits that only record planning state Overdeck
 * writes by itself: the backlog sequence, order books and the Flywheel's notes.
 * Landed this week and Recent changes both use it. Every other
 * `chore(workspace):` commit is work.
 */
import type { ProjectCommit } from '@overdeck/contracts'

/** A subject GitHub's squash merge wrote: it ends in the PR number. */
export const VIA_PR = /\(#\d+\)$/

const BOOKKEEPING = /^chore\((?:orders\): |workspace\): (?:backlog sequence$|flywheel (?:state|report)$|order book ))/

export function isBookkeepingCommit(commit: Pick<ProjectCommit, 'subject'>): boolean {
  return BOOKKEEPING.test(commit.subject) && !VIA_PR.test(commit.subject)
}
