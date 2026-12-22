import { join } from 'node:path';

/**
 * Where the harnesses keep conversations under the home directory, read-denied when present
 * (PAN-7023). `~/.claude/projects` is not listed: it is always denied, except for the agent's own
 * directory in it (`claudeProjects`). `~/.codex` is in `HOME_SECRET_ENTRIES`. The transcripts of
 * agents on other harnesses lie under `<OVERDECK_HOME>/agents/<id>/`, which stays readable (R-9).
 */
export const HOME_TRANSCRIPT_ENTRIES: readonly string[] = [
  join('.claude', 'history.jsonl'),
  join('.claude', 'paste-cache'),
  join('.pi', 'agent', 'sessions'),
  join('.pi', 'agent', 'run-history.jsonl'),
  join('.omp', 'agent', 'sessions'),
  join('.omp', 'agent', 'terminal-sessions'),
  join('.omp', 'agent', 'history.db*'),
  join('.kimi-code', 'sessions'),
  join('.kimi-code', 'user-history'),
  join('.kimi', 'sessions'),
  join('.kimi', 'user-history'),
  join('.grok', 'sessions'),
  join('.local', 'share', 'opencode'),
  join('.gemini', 'tmp'),
  join('.gemini', 'history'),
  join('.gemini', 'antigravity*'),
];
