/**
 * Assembles TimelapseData from a repository and writes it deterministically.
 *
 * The output carries no wall-clock time: `meta.ref` is the resolved commit sha
 * and `meta.refDate` that commit's committer time, so the same ref always
 * serializes to the same bytes (NFR-4).
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pack } from '../core/packed.js';
import { SCHEMA_VERSION, TimelapseDataError, validateTimelapseData, type TimelapseData, type TimelapseMeta } from '../core/schema.js';
import { loadMilestones } from './captions.js';
import { readGitEvents } from './git-events.js';
import { DEFAULT_EXCLUDES } from './globs.js';

export interface BuildTimelapseOptions {
  repo: string;
  ref?: string;
  /** Exclusive base revision; see ReadGitEventsOptions.from. */
  from?: string;
  excludes?: readonly string[];
  authorMap?: Readonly<Record<string, string>>;
  /** A captions file (`<epoch>|<label>` lines) or a `.json` Milestone[] file. */
  milestonesFile?: string;
  title?: string;
  /** The environment git runs with; the process's, without its repository variables, by default. */
  env?: NodeJS.ProcessEnv;
}

export async function buildTimelapseData(options: BuildTimelapseOptions): Promise<TimelapseData> {
  const { repo, ref = 'HEAD', from, excludes = DEFAULT_EXCLUDES, authorMap = {}, milestonesFile, title, env } = options;
  const { events, refSha, refDate } = await readGitEvents({ repo, ref, from, excludes, authorMap, env });
  const meta: TimelapseMeta = {};
  if (title !== undefined) meta.title = title;
  meta.ref = refSha;
  meta.refDate = refDate;
  meta.source = 'git';
  const data: TimelapseData = { schemaVersion: SCHEMA_VERSION, meta, events };
  if (milestonesFile !== undefined) {
    data.milestones = [...(await loadMilestones(milestonesFile))].sort((a, b) => a.t - b.t);
  }
  const result = validateTimelapseData(data);
  if (!result.ok) throw new TimelapseDataError(result.errors);
  return data;
}

export interface SerializeOptions {
  /** Write the packed form (default) or the object form. */
  packed?: boolean;
}

/** JSON without indentation plus a trailing newline. */
export function serializeTimelapse(data: TimelapseData, options: SerializeOptions = {}): string {
  const { packed = true } = options;
  return `${JSON.stringify(packed ? pack(data) : data)}\n`;
}

export async function writeTimelapseFile(path: string, data: TimelapseData, options: SerializeOptions = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeTimelapse(data, options));
}
