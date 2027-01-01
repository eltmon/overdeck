/** PAN-8199: the client for the ready-made jobs, for taking over bots from other tools, and for the export. See docs/managed-bots/library.md. */
import type {
  ManagedBotExport, ManagedBotImportAccept, ManagedBotImported, ManagedBotImportFrom, ManagedBotImportPreview, ManagedBotImports, ManagedBotImportUndone, ManagedBotJobChoices,
  ManagedBotJobCreated, ManagedBotJobPreview, ManagedBotJobUpdate, ManagedBotLibrary, ManagedBotSkillDecision, ManagedBotSpecialistReport, ManagedBotWork,
} from '@overdeck/contracts';

import { ManagedBotChatError, post, postOnce, read } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

export const libraryKey = (...part: string[]) => ['managed-bot-library', ...part] as const;

const ROOT = '/api/managed-bots';
const ofBot = (botId: string, part: string): string => `${ROOT}/${encodeURIComponent(botId)}/${part}`;

/** For a query: an answer that is no value is an error with its code. */
export async function valueOf<T>(answer: Promise<ManagedBotAnswer<T>>): Promise<T> {
  const given = await answer;
  if (!given.ok) throw new ManagedBotChatError(given.failure.error, given.failure.code);
  return given.value;
}

export const loadLibrary = (): Promise<ManagedBotLibrary> => read(`${ROOT}/library`);
/** Writes nothing. */
export const previewJob = (jobId: string, choices: ManagedBotJobChoices) => post<ManagedBotJobPreview>(`${ROOT}/library/${encodeURIComponent(jobId)}/preview`, null, choices);
export const createFromJob = (jobId: string, choices: ManagedBotJobChoices) => postOnce<ManagedBotJobCreated>(`${ROOT}/library/${encodeURIComponent(jobId)}/create`, null, choices);

/** How the bot stands to its job. Writes nothing. */
export const lookAtJob = (botId: string) => post<ManagedBotJobUpdate>(ofBot(botId, 'library'), null, {});
export const updateFromJob = (botId: string, digest: string) => postOnce<ManagedBotJobUpdate>(ofBot(botId, 'library'), null, { digest });

export const loadReport = (botId: string): Promise<ManagedBotSpecialistReport> => read(ofBot(botId, 'specialist'));
export const sendFinding = (botId: string, finding: string, digest: string) => postOnce<ManagedBotWork>(ofBot(botId, 'specialist'), 'work', { finding, digest });

/** Writes nothing. */
export const previewImport = (from: ManagedBotImportFrom) => post<ManagedBotImportPreview>(`${ROOT}/imports/preview`, null, from);
/** Saves exactly what was shown with this digest, and of that only the parts in `take`. */
export const acceptImport = (accept: Omit<ManagedBotImportAccept, 'operationId'>) => postOnce<ManagedBotImported>(`${ROOT}/imports`, null, accept);
export const undoImport = (importId: string) => post<ManagedBotImportUndone>(`${ROOT}/imports/${encodeURIComponent(importId)}/undo`, null, {});
export const loadImports = (botId: string): Promise<ManagedBotImports> => read(ofBot(botId, 'imports'));
export const decideSkill = (botId: string, decision: Omit<ManagedBotSkillDecision, 'operationId'>) => postOnce<ManagedBotImports>(ofBot(botId, 'imported-skills'), null, decision);
export const loadExport = (botId: string): Promise<ManagedBotExport> => read(ofBot(botId, 'export'));
