import { normalizeHarnessName, type RuntimeName } from '@overdeck/contracts';
import { queryTerms } from '../conversation-search/match-context.js';
import { isExactTitle, type TitleMatchedConversation } from '../conversation-search/group-hits.js';
import { getOverdeckDatabase } from './infra.js';
import { isConversationStartedBy, type ConversationStartedBy } from './conversation-started-by.js';

const MAX_SQL_TERMS = 8;
const SQL_CANDIDATE_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/** A title match plus who started the conversation (PAN-5849 D8). */
export interface TitleSearchMatch extends TitleMatchedConversation {
  harness: RuntimeName | null;
  model: string | null;
  /** The starter's title (else name), for agent rows only. */
  startedFrom: string | null;
}

/** D9: every query term must prefix at least one word of the title, words split by the same term regex. */
export function titleMatchesQuery(title: string, query: string): boolean {
  const terms = queryTerms(query);
  if (terms.length === 0) return false;
  const titleWords = queryTerms(title);
  return terms.every((term) => titleWords.some((word) => word.startsWith(term)));
}

function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function toIso(value: number | string | Date | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}

interface TitleSearchRow {
  name: string;
  title: string;
  project_key: string | null;
  cwd: string;
  harness: string | null;
  model: string | null;
  archived_at: number | null;
  created_at: number;
  last_attached_at: number | null;
  claude_session_id: string | null;
  started_by: string | null;
  started_from: string | null;
}

export function searchConversationTitles(query: string, limit = DEFAULT_LIMIT): TitleSearchMatch[] {
  const terms = queryTerms(query).slice(0, MAX_SQL_TERMS);
  if (terms.length === 0) return [];

  const likeClauses = terms.map(() => `lower(c.title) LIKE ? ESCAPE '\\'`).join(' AND ');
  const params = terms.map((term) => `%${escapeLikeTerm(term)}%`);
  // Longer words first, so that no word is taken out of the middle of another.
  const byLength = [...terms].sort((a, b) => b.length - a.length);
  const withoutTerms = byLength.reduce((title) => `replace(${title}, ?, '')`, 'lower(c.title)');

  const rows = getOverdeckDatabase()
    .prepare(
      `SELECT c.name, c.title, c.project_key, c.cwd, c.harness, c.model, c.archived_at, c.created_at, c.last_attached_at,
        c.started_by AS started_by, COALESCE(s.title, s.name) AS started_from,
        (SELECT cf.locator FROM conversation_files cf
          WHERE cf.conversation_id = c.id AND cf.harness = 'claude-code'
          ORDER BY cf.created_at ASC, cf.id ASC LIMIT 1) AS claude_session_id
       FROM conversations c
       LEFT JOIN conversations s ON s.id = COALESCE(c.started_by_conversation_id, c.parent_conversation_id, c.critic_of_conversation_id)
       WHERE c.title IS NOT NULL AND c.title <> ''
         AND c.name NOT LIKE 'agent-%' AND c.name NOT LIKE 'planning-%' AND c.name NOT LIKE 'specialist-%' AND c.name NOT LIKE 'mbot-%'
         AND ${likeClauses}
       ORDER BY ${withoutTerms} GLOB '*[a-z0-9]*' ASC, COALESCE(c.last_attached_at, c.created_at) DESC
       LIMIT ${SQL_CANDIDATE_LIMIT}`,
    )
    // Titles with no other word than those of the query come first, however old they are (PAN-2649).
    .all(...params, ...byLength) as TitleSearchRow[];

  const matches: TitleSearchMatch[] = [];
  for (const row of rows) {
    if (!titleMatchesQuery(row.title, query)) continue;
    const startedBy = isConversationStartedBy(row.started_by) ? row.started_by : 'unknown';
    matches.push({
      conversationId: row.name,
      projectKey: row.project_key,
      title: row.title,
      archived: row.archived_at != null,
      sessionId: row.claude_session_id,
      cwd: row.cwd,
      lastActivityAt: toIso(row.last_attached_at ?? row.created_at),
      harness: normalizeHarnessName(row.harness),
      model: row.model,
      startedBy,
      startedFrom: startedBy === 'agent' ? row.started_from : null,
    });
  }
  // The sort keeps the order of equal rows, so this only takes exact titles to the front.
  return matches.sort((a, b) => Number(isExactTitle(b.title, query)) - Number(isExactTitle(a.title, query))).slice(0, limit);
}
