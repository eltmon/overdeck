/**
 * PAN-6966: the issues a Claude Code conversation launched, read from its
 * transcript, for `pan conv tree`.
 *
 * A launch is an assistant `tool_use` block that is either a `Bash` call whose
 * command runs `pan start <ID>` or `pan handoff … --issue <ID>`, or an MCP
 * `start_issue` call with an `issueId`. The command is split into segments on
 * `&&`, `||`, `;`, `|`, newlines, `$(` and `(`; only a segment that starts with
 * the verb counts, so `pan tell x "run pan start PAN-2"` yields nothing. User
 * records, tool results and malformed lines yield nothing and never throw.
 * Other harnesses are not scanned (the caller reports them as not scanned).
 */
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { RALLY_ID } from '../issue-id-pattern.js';

const ISSUE_ID = new RegExp(`^(?:${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)$`, 'i');
const SEGMENT_SEPARATOR = /&&|\|\||;|\||\n|\$\(|\(/;
const LEADING_ENV_ASSIGNMENTS = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;
const START_ISSUE_TOOL = /(^|__)start_issue$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strips surrounding quotes and a closing parenthesis left by `$(…)`. */
function cleanToken(token: string): string {
  return token.replace(/^['"]+/, '').replace(/['")]+$/, '');
}

function issueIdOf(token: string | undefined): string | null {
  if (token === undefined) return null;
  const cleaned = cleanToken(token);
  return ISSUE_ID.test(cleaned) ? cleaned : null;
}

function launchesInCommand(command: string): string[] {
  const ids: string[] = [];
  for (const raw of command.split(SEGMENT_SEPARATOR)) {
    const segment = raw.trim().replace(LEADING_ENV_ASSIGNMENTS, '');
    const tokens = segment.split(/\s+/).filter((token) => token !== '');
    if (tokens[0] !== 'pan') continue;
    if (tokens[1] === 'start') {
      for (const token of tokens.slice(2)) {
        const id = issueIdOf(token);
        if (id) { ids.push(id); break; }
      }
    } else if (tokens[1] === 'handoff') {
      for (let index = 2; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        const id = token === '--issue'
          ? issueIdOf(tokens[index + 1])
          : token.startsWith('--issue=') ? issueIdOf(token.slice('--issue='.length)) : null;
        if (id) { ids.push(id); break; }
      }
    }
  }
  return ids;
}

/** Issue ids one Claude Code JSONL line launches (PRD section 4.4); [] for anything else. Never throws. */
export function launchesInTranscriptLine(line: string): string[] {
  if (!line.includes('pan start') && !line.includes('pan handoff') && !line.includes('start_issue')) return [];
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isRecord(entry) || entry.type !== 'assistant' || !isRecord(entry.message)) return [];
  const content = entry.message.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_use' || typeof block.name !== 'string' || !isRecord(block.input)) continue;
    if (block.name === 'Bash' && typeof block.input.command === 'string') {
      ids.push(...launchesInCommand(block.input.command));
    } else if (START_ISSUE_TOOL.test(block.name) && typeof block.input.issueId === 'string') {
      const id = issueIdOf(block.input.issueId);
      if (id) ids.push(id);
    }
  }
  return ids.map((id) => id.toUpperCase());
}

/** Streams the file line by line and returns de-duplicated, upper-cased ids in first-seen order; [] when the file cannot be read. */
export async function readTranscriptLaunches(path: string): Promise<string[]> {
  const seen = new Set<string>();
  try {
    await access(path);
  } catch {
    return [];
  }
  const stream = createReadStream(path, { encoding: 'utf8', flags: 'r' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      for (const id of launchesInTranscriptLine(line)) seen.add(id);
    }
  } catch {
    // A read error mid-file keeps what was found so far.
  } finally {
    lines.close();
    stream.destroy();
  }
  return [...seen];
}
