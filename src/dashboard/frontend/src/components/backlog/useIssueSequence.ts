/**
 * PAN-8032: the sequence facts of one issue, for the views of that issue. The
 * server cuts the whole answer (`src/lib/backlog/issue-slice.ts`), so the page
 * and these views cannot disagree. Every invalidation of `['backlog-sequence']`
 * reaches both keys.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { pauseAfterFailure } from '../../lib/readAgain';
import type { SequenceResponse } from './sequence';

export interface SequenceRead<T> {
  /** `failed` only while there is nothing to show; it stays during the next try. */
  state: 'loading' | 'failed' | 'ready';
  data: T | undefined;
  refetch: () => void;
}

export interface SequenceChoice { issueId: string; title: string }

async function read<T>(query: string): Promise<T> {
  const res = await fetch(`/api/backlog/sequence?${query}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

function sequenceRead<T>({ data, errorUpdateCount, refetch }: UseQueryResult<T>): SequenceRead<T> {
  return {
    state: data !== undefined ? 'ready' : errorUpdateCount > 0 ? 'failed' : 'loading',
    data,
    refetch: () => { void refetch(); },
  };
}

/** The sequence, cut to what decides about this issue. `data.project` is the issue's own project. */
export function useIssueSequence(issueId: string, enabled = true): SequenceRead<SequenceResponse> {
  const id = issueId.toUpperCase();
  return sequenceRead(useQuery({
    queryKey: ['backlog-sequence', 'issue', id],
    queryFn: async () => {
      const answer = await read<SequenceResponse>(`issue=${encodeURIComponent(id)}`);
      if (!Array.isArray(answer.nodes) || !Array.isArray(answer.edges)) throw new Error('Invalid sequence response');
      return answer;
    },
    enabled,
    ...pauseAfterFailure(60_000),
  }));
}

/** The ranked issues of a project, to choose one from; null is the dashboard's own project. */
export function useSequenceChoices(project: string | null, enabled = true): SequenceRead<SequenceChoice[]> {
  return sequenceRead(useQuery({
    queryKey: ['backlog-sequence', 'choices', project],
    queryFn: async () => (await read<{ choices: SequenceChoice[] }>(`${project ? `project=${encodeURIComponent(project)}&` : ''}choices=1`)).choices,
    enabled,
    ...pauseAfterFailure(false),
  }));
}
