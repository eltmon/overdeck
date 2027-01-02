/**
 * PAN-8466: a ticket that goes on after a merged part, for the derived issue
 * state (`derived-issue-state.ts`). Both loaders read the fact here, and the
 * pure rule asks here what the merge of the pull request means.
 *
 * Types are structural here, so this module does not import
 * `derived-issue-state.ts` back (`lint:circular` counts type-only imports).
 */
import { type BackendPane, type DerivedMergedSlice, isPaneStateLive } from '@overdeck/contracts';

import { hasEpicLabel } from '../backlog/pickup.js';
import { type NextPart, readNextPart } from '../planning/next-part.js';

interface MergeFacts {
  readonly issueOpen: boolean | null;
  readonly labels: readonly string[];
  readonly prMerged: boolean;
  readonly nextPart?: NextPart;
}

/**
 * The next part of an open issue whose pull request `pr` merged the part before
 * it. Another pull request than the recorded one ends it: an open one shows the
 * part itself, and a merged one is that part's merge.
 */
export function nextPartFact(workspacePath: string, issueOpen: boolean | undefined, pr: { readonly number: number; readonly merged: boolean } | null | undefined): { nextPart?: NextPart } {
  if (issueOpen !== true || !pr?.merged) return {};
  const nextPart = readNextPart(workspacePath);
  return nextPart?.mergedPr === pr.number ? { nextPart } : {};
}

/**
 * The pull request merged one part, and the issue goes on: it asked for its next
 * part, or it is an open epic (PAN-5279). An unknown tracker (`issueOpen: null`)
 * never qualifies: without the tracker there is no label to read.
 */
export function goesOnAfterMerge(facts: MergeFacts): boolean {
  return facts.issueOpen === true && facts.prMerged && (facts.nextPart !== undefined || hasEpicLabel(facts.labels));
}

/** The merged part as readers see it, with who works on the next one. */
export function mergedSliceOf(facts: MergeFacts & { readonly panes: readonly BackendPane[] }, pr: { readonly number: number; readonly url: string }): DerivedMergedSlice {
  const slice = { number: pr.number, url: pr.url };
  if (!facts.nextPart) return slice;
  const { part, mergedPart } = facts.nextPart;
  const live = facts.panes.filter((pane) => isPaneStateLive(pane.state));
  // Never `derived.plan`: it is empty while a spec exists, and the merged part left one.
  const phase = live.some((pane) => pane.role === 'plan') ? 'planning' : live.length > 0 ? 'building' : 'waiting';
  return { ...slice, nextPart: { part, mergedPart, phase } };
}
