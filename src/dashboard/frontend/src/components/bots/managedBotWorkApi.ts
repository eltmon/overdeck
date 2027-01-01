/**
 * PAN-8191 WI-3: the client for issues and pull requests sent to managed bots, `/api/managed-bots/work`.
 *
 * The server decides which bot can take a target and says why another one cannot. A send that failed or got no answer
 * keeps its operation id, so the same request sent again is the same work and never a second chat.
 */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotWork, ManagedBotWorkChoices, ManagedBotWorkProgress } from '@overdeck/contracts';

import { fileContent, post, read } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

export const MANAGED_BOT_WORK_QUERY_KEY = ['managed-bot-work'] as const;

const OPEN_POLL_MS = 5000;
const QUIET_POLL_MS = 30_000;

/** Which bots can take it now. Asked again while the page is open, because a computer comes and goes. */
export const useManagedBotWorkChoices = (target: string) =>
  useQuery({
    queryKey: [...MANAGED_BOT_WORK_QUERY_KEY, 'targets', target],
    queryFn: () => read<ManagedBotWorkChoices>(`/api/managed-bots/work/targets?target=${encodeURIComponent(target)}`),
    enabled: target !== '', refetchInterval: 10_000, retry: false, networkMode: 'always',
  });

/** The work of a chat or of a bot, or one piece of work. A chat that has none can get some: the bot asks for a start, and the operator allows it. */
export const useManagedBotWork = (of: { chat: string } | { bot: string } | { id: string }) =>
  useQuery({
    queryKey: [...MANAGED_BOT_WORK_QUERY_KEY, of],
    queryFn: async (): Promise<readonly ManagedBotWorkProgress[]> => {
      if ('id' in of) return [(await read<{ work: ManagedBotWorkProgress }>(`/api/managed-bots/work/${encodeURIComponent(of.id)}`)).work];
      const { work } = await read<{ work?: ManagedBotWorkProgress[] }>(`/api/managed-bots/work?${new URLSearchParams(of).toString()}`);
      return Array.isArray(work) ? work : [];
    },
    refetchInterval: ({ state: { data, error } }) => (error || data?.some(({ state }) => state === 'open') ? OPEN_POLL_MS : QUIET_POLL_MS),
    retry: false, networkMode: 'always',
  });

export interface ManagedBotWorkRequest {
  readonly target: string;
  readonly note: string;
  readonly files: readonly File[];
  readonly workers: boolean;
  readonly track: boolean;
}

const unanswered = new Map<string, string>();

export async function sendManagedBotWork(botId: string, { target, note, files, workers, track }: ManagedBotWorkRequest): Promise<ManagedBotAnswer<ManagedBotWork>> {
  const request = JSON.stringify([botId, target, note, files.map(({ name, size, lastModified }) => [name, size, lastModified]), workers, track]);
  const operationId = unanswered.get(request) ?? crypto.randomUUID();
  unanswered.set(request, operationId);
  const contents: { name: string; type: string; contentBase64: string }[] = [];
  for (const file of files) {
    const content = await fileContent(file);
    if (!content.ok) return { ok: false, failure: { ...content.failure, error: `${file.name}: ${content.failure.error}` } };
    contents.push(content.value);
  }
  const answer = await post<ManagedBotWork>(`/api/managed-bots/${encodeURIComponent(botId)}/work`, 'work', { target, note, files: contents, workers, track, operationId });
  // A file can have changed under the same name and size: then the id stands for something else.
  if (answer.ok || answer.failure.code === 'operation-reused') unanswered.delete(request);
  return answer;
}

export const stopManagedBotWork = (workId: string) => post<ManagedBotWorkProgress>(`/api/managed-bots/work/${encodeURIComponent(workId)}/stop`, 'work', {});
