/**
 * Parses the reset instant out of a Claude Code usage-limit message
 * (PAN-4641 WI-1, FR-2).
 *
 * Claude Code writes `You've hit your session limit · resets 9am
 * (America/New_York)` or `… · resets Oct 1, 3pm (America/New_York)` on the
 * limit error record. The structured `quotaLimits.resetsAt` is the precise
 * source; this text is the fallback when that field is absent. The phrase
 * names a wall-clock time in an IANA zone, so the conversion to UTC goes
 * through that zone's offset at the target instant (DST-aware). Pure, no I/O.
 */

const RESET_PATTERN =
  /resets\s+(?:([A-Z][a-z]{2})\s+(\d{1,2}),\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function resolveZone(candidate: string | undefined): string {
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {
      // Unknown IANA name: fall back to the process zone.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallParts(epochMs: number, zone: string): WallParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(epochMs));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month') - 1,
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** The zone's UTC offset (ms) at `epochMs`: wall time read as UTC minus the instant. */
function zoneOffsetMs(epochMs: number, zone: string): number {
  const wall = wallParts(epochMs, zone);
  return Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second) - epochMs;
}

/** The UTC instant of a wall-clock time in `zone`. `day` may overflow; `Date.UTC` normalizes it. */
function wallTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - zoneOffsetMs(guess, zone);
  // Recompute at the candidate instant once so a DST transition between
  // `guess` and the real instant is applied.
  return guess - zoneOffsetMs(first, zone);
}

/** PAN-4641: the reset instant in a Claude Code limit message ("resets 9am (America/New_York)"). */
export function parseLimitResetText(text: string, at: Date): string | null {
  const match = RESET_PATTERN.exec(text);
  if (!match) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = match;

  const hour = (Number(hourText) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  const minute = minuteText ? Number(minuteText) : 0;
  const zone = resolveZone(zoneText?.trim());
  const atMs = at.getTime();
  const today = wallParts(atMs, zone);

  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    if (month < 0) return null;
    const day = Number(dayText);
    let result = wallTimeToUtc(today.year, month, day, hour, minute, zone);
    if (result <= atMs) result = wallTimeToUtc(today.year + 1, month, day, hour, minute, zone);
    return new Date(result).toISOString();
  }

  let result = wallTimeToUtc(today.year, today.month, today.day, hour, minute, zone);
  if (result <= atMs) result = wallTimeToUtc(today.year, today.month, today.day + 1, hour, minute, zone);
  return new Date(result).toISOString();
}

const TRY_AGAIN_IN_PATTERN = /try again in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i;

const TRY_AGAIN_AT_PATTERN =
  /try again at\s+(?:([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The text names a time to the minute; the provider's real reset lands within that minute. */
const MINUTE_SLACK_MS = 60_000;

/**
 * PAN-6057: the reset instant in a Codex or ACP limit message — "try again at
 * 2:48 PM.", "try again at Jan 2nd, 2027 3:05 PM." (server local time, plus
 * 60 s because the text drops seconds; a bare time rolls to the next future
 * instant after `at`) or "try again in 5 minutes" (relative to `at`). Null
 * when the text has no "try again" phrase. Pure, no I/O.
 */
export function parseTryAgainText(text: string, at: Date): string | null {
  const atMs = at.getTime();
  const relative = TRY_AGAIN_IN_PATTERN.exec(text);
  if (relative) {
    const unit = relative[2]!.toLowerCase();
    const unitMs = UNIT_MS[unit.startsWith('min') ? 'm' : unit[0]!];
    if (unitMs === undefined) return null;
    return new Date(atMs + Number(relative[1]) * unitMs).toISOString();
  }

  const match = TRY_AGAIN_AT_PATTERN.exec(text);
  if (!match) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem] = match;
  const hour = (Number(hourText) % 12) + (meridiem!.toLowerCase() === 'pm' ? 12 : 0);
  const minute = minuteText ? Number(minuteText) : 0;
  const zone = resolveZone(undefined);
  const today = wallParts(atMs, zone);

  let result: number;
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    if (month < 0) return null;
    const day = Number(dayText);
    const year = yearText ? Number(yearText) : today.year;
    result = wallTimeToUtc(year, month, day, hour, minute, zone);
    if (!yearText && result <= atMs) result = wallTimeToUtc(year + 1, month, day, hour, minute, zone);
  } else {
    result = wallTimeToUtc(today.year, today.month, today.day, hour, minute, zone);
    if (result <= atMs) result = wallTimeToUtc(today.year, today.month, today.day + 1, hour, minute, zone);
  }
  return new Date(result + MINUTE_SLACK_MS).toISOString();
}
