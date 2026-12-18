/** @overdeck/timelapse Node entry: the git data builder. */
export { buildTimelapseData, serializeTimelapse, writeTimelapseFile } from './build-data.js';
export type { BuildTimelapseOptions, SerializeOptions } from './build-data.js';
export { loadMilestones, parseCaptions } from './captions.js';
export { readGitEvents } from './git-events.js';
export type { GitEventsResult, ReadGitEventsOptions } from './git-events.js';
export { DEFAULT_EXCLUDES, compileGlob, isExcluded } from './globs.js';
export { escapeHtml, jsonForScript, renderStandalonePage, scriptForHtml } from './html-page.js';
export type { StandalonePageOptions } from './html-page.js';
