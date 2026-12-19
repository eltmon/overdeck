/**
 * @overdeck/timelapse browser core. DOM-only: it imports nothing outside
 * packages/timelapse/src/ and no Node built-ins (tsconfig.json enforces both).
 */
export type {
  Attributes,
  Milestone,
  TimelapseAction,
  TimelapseData,
  TimelapseEvent,
  TimelapseMeta,
  Track,
  TrackPoint,
  ValidationError,
  ValidationResult,
} from './schema.js';
export { MAX_VALIDATION_ERRORS, SCHEMA_VERSION, TimelapseDataError, validateTimelapseData } from './schema.js';
export type { PackedCommit, PackedTimelapseData } from './packed.js';
export { PACKED_FORMAT, isPacked, pack, unpack } from './packed.js';
export { DEFAULT_NO_WEBGL, DEFAULT_SPEEDS, mount, normalizeData } from './mount.js';
export type {
  CaptureOptions,
  MountOptions,
  PlaybackState,
  PlayerContext,
  PlayerEvent,
  PlayerState,
  PlayerStats,
  SelectFileInfo,
  TimelapseCapture,
  TimelapseController,
} from './mount.js';
export type { LegendEntry } from './colors.js';
export { DEFAULT_THEME } from './theme.js';
export type { ThemeTokens } from './theme.js';
export { monthLabel } from './months.js';
