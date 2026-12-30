/**
 * pan conversations search — FTS5 + filter + semantic search (PAN-457)
 */

import { Effect } from 'effect';
import chalk from 'chalk';
import { providerKeySettingsUrl } from '@overdeck/contracts';
import { searchSessions, describeSearchScope, resolveSemanticProvider } from '../../../lib/conversations/search.js';
import type { RawFilter, SearchMode, SearchResult } from '../../../lib/conversations/search.js';
import { describeEmptyConversationSearch } from '../../../lib/conversation-search/index-state.js';
import { getConversationsConfig } from '../../../lib/config-yaml.js';
import type { RuntimeConversationsConfig } from '../../../lib/config-yaml.js';
import { getDashboardApiUrl } from '../../../lib/config.js';
import { describeEmbeddingFailure } from '../../../lib/conversations/embeddings/failure.js';
import type { EmbeddingFailureDescription } from '../../../lib/conversations/embeddings/failure.js';
import { exitCli } from '../../exit.js';
import { formatTable, formatBrief, formatIds } from './format.js';
import { printNoResults } from './no-results.js';
import { formatTranscriptBrief, formatTranscriptIds, formatTranscriptTable } from './transcript-format.js';
import { runTranscriptSearch } from './transcript-search.js';

/** D2: the transcript path runs for a bare query with no filter, --summaries, --semantic or --similar flag. */
export function wantsTranscriptSearch(
  query: string | undefined,
  opts: Record<string, string | boolean | string[] | undefined>,
): boolean {
  if (!query?.trim()) return false;
  const disqualifyingFlags = [
    'workspace', 'model', 'since', 'after', 'before', 'minCost', 'maxCost', 'minMessages',
    'managed', 'unmanaged', 'enriched', 'notEnriched', 'issue', 'similar', 'semantic', 'summaries',
  ] as const;
  if (disqualifyingFlags.some((key) => opts[key])) return false;
  for (const key of ['tag', 'tool', 'file'] as const) {
    const value = opts[key];
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) return false;
  }
  return true;
}

/** PAN-3771 WI-7: why the summary path found nothing, per mode, with enough catalog context to act on. */
function summaryEmptyLines(
  mode: SearchMode,
  query: string | undefined,
  filter: RawFilter,
  transcriptPathAttempted: boolean,
): string[] {
  if (mode === 'filter') {
    const lines = ['No sessions found.'];
    if (describeSearchScope({}).total === 0) {
      lines.push('The session catalog is empty. Run pan conversations scan to index your transcripts.');
    }
    return lines;
  }

  if (mode === 'fts' || mode === 'fts+filter') {
    const q = query?.trim() ?? '';
    const { total, enriched } = describeSearchScope(filter);
    const lines = [`No sessions matched "${q}" in session summaries.`];
    lines.push(
      enriched === 0
        ? `None of the ${total} sessions in scope has a summary, so summary search cannot match anything. Run pan conversations enrich to write summaries.`
        : `${enriched} of ${total} sessions in scope have a summary; only those are searched.`,
    );
    if (!transcriptPathAttempted) {
      lines.push(`To search transcript text, run pan conversations search "${q}" with no filter flags.`);
    }
    return lines;
  }

  // semantic | semantic+fts
  const { total, embedded } = describeSearchScope(filter);
  return [
    'No sessions matched.',
    `${embedded} of ${total} sessions in scope have a session embedding. Run pan conversations enrich, then pan conversations embed, to create them.`,
  ];
}

/** The exact CLI line for a semantic search failure (PAN-6730 Decisions). */
export function formatSemanticSearchFailure(f: EmbeddingFailureDescription): string {
  const fix = f.fix.charAt(0).toUpperCase() + f.fix.slice(1);
  return `Semantic search failed: ${f.reason}. ${fix}, or search without --semantic.`;
}

export async function searchAction(
  query: string | undefined,
  opts: Record<string, string | boolean | string[] | undefined>,
  overrides: Partial<{ transcriptSearch: typeof runTranscriptSearch }> = {},
): Promise<void> {
  const limit = parseInt((opts['limit'] as string) ?? '20', 10);
  const offset = parseInt((opts['offset'] as string) ?? '0', 10);
  const format = (opts['format'] as string) ?? 'table';

  const transcriptPathAttempted = wantsTranscriptSearch(query, opts);
  if (transcriptPathAttempted) {
    const transcriptSearch = overrides.transcriptSearch ?? runTranscriptSearch;
    const outcome = await transcriptSearch(query!.trim(), { limit, offset });
    if (outcome.kind === 'ok') {
      if (outcome.hits.length === 0) {
        printNoResults(format, [describeEmptyConversationSearch(query!, outcome.index), ...(outcome.coverage ? [outcome.coverage] : [])]);
        return;
      }
      switch (format) {
        case 'json':
          console.log(JSON.stringify(outcome.hits, null, 2));
          break;
        case 'brief':
          formatTranscriptBrief(outcome.hits);
          break;
        case 'ids':
          formatTranscriptIds(outcome.hits);
          break;
        default:
          formatTranscriptTable(outcome.hits, { offset, durationMs: outcome.durationMs, semantic: outcome.semantic });
          break;
      }
      // On stderr, so json and ids stay readable for a program.
      if (outcome.coverage) console.error(chalk.dim(outcome.coverage));
      return;
    }
    console.error(chalk.yellow(`Transcript search is unavailable: ${outcome.reason}. Searching session summaries instead.`));
  }

  const filter: RawFilter = {};
  if (opts['workspace']) filter.workspacePath = opts['workspace'] as string;
  if (opts['model']) filter.primaryModel = opts['model'] as string;
  if (opts['since']) filter.since = opts['since'] as string;
  if (opts['after']) filter.after = opts['after'] as string;
  if (opts['before']) filter.before = opts['before'] as string;
  if (opts['minCost']) filter.minCost = parseFloat(opts['minCost'] as string);
  if (opts['maxCost']) filter.maxCost = parseFloat(opts['maxCost'] as string);
  if (opts['minMessages']) filter.minMessages = parseInt(opts['minMessages'] as string, 10);
  if (opts['managed']) filter.managed = true;
  if (opts['unmanaged']) filter.unmanaged = true;
  if (opts['enriched']) filter.enriched = true;
  if (opts['notEnriched']) filter.notEnriched = true;
  // --tag can be repeated (commander stores as array) or comma-separated
  if (opts['tag']) {
    const raw = opts['tag'];
    filter.tags = Array.isArray(raw)
      ? raw.flatMap((t) => t.split(',').map((s) => s.trim()))
      : (raw as string).split(',').map((t) => t.trim());
  }
  if (opts['tool']) {
    const raw = opts['tool'];
    filter.tools = Array.isArray(raw)
      ? raw
      : (raw as string).split(',').map((t) => t.trim());
  }
  if (opts['file']) {
    const raw = opts['file'];
    filter.files = Array.isArray(raw)
      ? raw
      : (raw as string).split(',').map((t) => t.trim());
  }
  if (opts['issue']) filter.issueId = opts['issue'] as string;

  const similarTo = opts['similar'] ? parseInt(opts['similar'] as string, 10) : undefined;
  const semanticQuery = opts['semantic'] as string | undefined;

  let config: RuntimeConversationsConfig | undefined;
  if (semanticQuery?.trim()) {
    config = await Effect.runPromise(getConversationsConfig());
  }

  let result: SearchResult;
  try {
    result = await searchSessions({
      q: query?.trim() || undefined,
      similarTo,
      semanticQuery,
      filter,
      limit,
      offset,
      config,
    });
  } catch (error) {
    const failure = semanticQuery?.trim() && config
      ? describeEmbeddingFailure(error, resolveSemanticProvider(config), providerKeySettingsUrl(getDashboardApiUrl(), 'openai'))
      : null;
    if (!failure) throw error;
    console.error(chalk.red(formatSemanticSearchFailure(failure)));
    return exitCli(1);
  }

  if (result.sessions.length === 0) {
    printNoResults(format, summaryEmptyLines(result.mode, query, filter, transcriptPathAttempted));
    return;
  }

  switch (format) {
    case 'json':
      console.log(JSON.stringify(result.sessions, null, 2));
      break;
    case 'brief':
      formatBrief(result.sessions);
      break;
    case 'ids':
      formatIds(result.sessions);
      break;
    default: {
      formatTable(result.sessions);
      const showing = `${offset + 1}–${offset + result.sessions.length} of ${result.total}`;
      const moreHint = result.total > offset + result.sessions.length
        ? chalk.dim(` (--offset ${offset + result.sessions.length} for next page)`)
        : '';
      console.log(chalk.dim(`  Mode: ${result.mode} · showing ${showing} · ${result.durationMs}ms`) + moreHint);
      break;
    }
  }
}
