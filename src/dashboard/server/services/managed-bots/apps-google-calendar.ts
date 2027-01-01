/**
 * PAN-8197: Google Calendar for a managed bot, kept to the calendars that the operator chose. Google itself keeps both sign-ins to the
 * calendars that the person owns.
 *
 * A change shows the event as it is, what becomes of it, who is invited and whether Google tells them. It is made with the etag of the event
 * that was shown, so an event that somebody changed in between stays as it is. `update` is used and not `patch`, because
 * Google describes that condition for `update` and `delete` only.
 */
import { MANAGED_BOT_APP_LEAD_MINUTES, MANAGED_BOT_APP_LIMIT_MAX, type ManagedBotOperationOffer } from '@overdeck/contracts';

import { GoogleError } from './apps-google-client.js';
import { ADDRESS, type Args, asText, cut, type GoogleAt, type GoogleWork, hashOf, maybeText, ONE_LINE, only, textOf, textsOf, wordsOfHtml } from './apps-google-parts.js';
import { AppRefusal } from './apps-refusals.js';
import { ownOffer } from './apps-source.js';
import { objectWith } from './authority-admission.js';
import { chatAnswer as answer } from './chats-binding.js';

const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars';
const CALENDAR_ID = /^(?:primary|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,200}@[A-Za-z0-9.-]{1,100})$/;
const EVENT_ID = /^[\w-]{5,1024}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const WHEN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const ZONE = /^[A-Za-z][\w+/-]{1,60}$/;
const EVENTS_MAX = 50;
const EVENT_PAGES = 10;
const GUESTS_MAX = 50;
const TEXT_MAX = 8_000;

interface When { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string }
interface CalendarEvent {
  readonly id: string;
  readonly etag?: string;
  readonly iCalUID?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  readonly start?: When;
  readonly end?: When;
  readonly attendees?: ReadonlyArray<{ readonly email?: string; readonly responseStatus?: string; readonly self?: boolean }>;
  readonly organizer?: { readonly email?: string };
  readonly htmlLink?: string;
  readonly hangoutLink?: string;
  readonly recurrence?: readonly string[];
}

const momentOf = (when: When | undefined): string => when?.dateTime ?? when?.date ?? '';
const guestsOf = (event: CalendarEvent): string[] => (event.attendees ?? []).flatMap(({ email }) => (email ? [email] : []));
/** What the operator reads before a change. The description is as it is stored, because its words can hide where a link leads. */
const shown = (event: CalendarEvent) => ({
  title: event.summary ?? '', start: momentOf(event.start), end: momentOf(event.end), location: event.location ?? '', description: event.description ?? '', guests: guestsOf(event),
});
/** What a bot reads about an event. */
const facts = (event: CalendarEvent) => ({ event: event.id, ...shown(event), description: wordsOfHtml(event.description ?? ''), organizer: event.organizer?.email ?? '', link: event.hangoutLink ?? '' });

function calendarOf({ app }: GoogleAt, args: Args): string {
  const calendar = maybeText(args, 'calendar', 300, CALENDAR_ID) ?? app.limits.calendars?.[0] ?? '';
  if (!(app.limits.calendars ?? []).includes(calendar)) throw new AppRefusal('outside-limits');
  return calendar;
}
const eventsUrl = (calendar: string, event?: string): string => `${CALENDAR}/${encodeURIComponent(calendar)}/events${event === undefined ? '' : `/${encodeURIComponent(event)}`}`;
const getEvent = ({ app, google }: GoogleAt, calendar: string, args: Args): Promise<CalendarEvent> => google.json<CalendarEvent>(app, eventsUrl(calendar, textOf(args, 'event', 1_024, EVENT_ID)));

async function listEvents({ app, google }: GoogleAt, calendar: string, from: string, to: string, query: string | null, max = EVENTS_MAX): Promise<readonly CalendarEvent[]> {
  const found: CalendarEvent[] = [];
  let pageToken = '';
  // Google can end a page early, also an empty one.
  for (let page = 0; page < EVENT_PAGES && found.length < max; page += 1) {
    const { items = [], nextPageToken = '' } = await google.json<{ items?: CalendarEvent[]; nextPageToken?: string }>(app, `${eventsUrl(calendar)}?${new URLSearchParams({ timeMin: from, timeMax: to, singleEvents: 'true', orderBy: 'startTime', maxResults: String(Math.min(max, 250)), ...(query === null ? {} : { q: query }), ...(pageToken ? { pageToken } : {}) })}`);
    found.push(...items.filter(({ status }) => status !== 'cancelled'));
    pageToken = nextPageToken;
    if (pageToken === '') break;
  }
  return found.slice(0, max);
}

// ---- what starts a rule ----

export interface ComingMeeting {
  /** The same meeting at the same time, in whichever calendar it was seen. */
  readonly key: string;
  readonly event: string;
  readonly text: string;
}

/** The meetings that begin within the lead time of the connection. Not those that last a whole day, and not one that the person declined. */
export async function comingMeetings(at: GoogleAt): Promise<readonly ComingMeeting[]> {
  const { app, nowMs } = at;
  const until = nowMs + (app.limits.leadMinutes ?? MANAGED_BOT_APP_LEAD_MINUTES.usual) * 60_000;
  const found = new Map<string, ComingMeeting>();
  for (const calendar of app.limits.calendars ?? []) {
    for (const event of await listEvents(at, calendar, new Date(nowMs).toISOString(), new Date(until).toISOString(), null, Infinity)) {
      const startMs = Date.parse(event.start?.dateTime ?? '');
      // Google also names what has begun already.
      if (!(startMs > nowMs && startMs <= until) || event.attendees?.some(({ self, responseStatus }) => self && responseStatus === 'declined')) continue;
      const key = hashOf([event.iCalUID ?? event.id, startMs]);
      const { title, start, end, location, description, guests } = shown(event);
      found.set(key, {
        key, event: event.id,
        text: [`Meeting: ${title}`, `Event: ${event.id}`, `Calendar: ${calendar}`, `From: ${start}`, `Until: ${end}`, ...(location ? [`Place: ${location}`] : []), ...(event.hangoutLink ? [`Link: ${event.hangoutLink}`] : []), ...(guests.length > 0 ? [`Guests: ${guests.join(', ')}`] : []), '', description].join('\n'),
      });
    }
  }
  return [...found.values()];
}

// ---- operations ----

const CALENDAR_FIELD = { type: 'string', description: 'One of the chosen calendars: its id, or primary. Without it, the first one.' };
const EVENT_FIELD = { type: 'string', description: 'The id from calendar_events or from the rule.' };
const LIST = ownOffer({
  name: 'calendar_events', readOnly: true, description: `Lists up to ${EVENTS_MAX} events of a chosen calendar between two moments, with their ids, guests and texts.`,
  inputSchema: { type: 'object', properties: { calendar: CALENDAR_FIELD, from: { type: 'string', description: 'Such as 2027-01-31T09:00:00Z.' }, to: { type: 'string' }, query: { type: 'string', description: 'Words to look for.' } }, required: ['from', 'to'] },
});
const GET = ownOffer({
  name: 'calendar_event', readOnly: true, description: 'Reads one event of a chosen calendar.', inputSchema: { type: 'object', properties: { calendar: CALENDAR_FIELD, event: EVENT_FIELD }, required: ['event'] },
});
const FIELDS = {
  title: { type: 'string' }, start: { type: 'string', description: 'Such as 2027-01-31T09:00:00+01:00, or 2027-01-31 for a whole day.' }, end: { type: 'string', description: 'As `start`. For whole days, the day after the last one.' },
  timeZone: { type: 'string', description: 'Such as Europe/Berlin. Needed for an event that repeats.' }, location: { type: 'string' }, description: { type: 'string' },
  guests: { type: 'array', items: { type: 'string' }, description: 'Plain addresses. The whole list: who is not in it is not invited any more.' },
  tellGuests: { type: 'boolean', description: 'Whether Google writes to the guests. false when you leave it out.' },
};
const CREATE = ownOffer({ name: 'calendar_create_event', readOnly: false, description: 'Asks to create an event in a chosen calendar.', inputSchema: { type: 'object', properties: { calendar: CALENDAR_FIELD, ...FIELDS }, required: ['title', 'start', 'end'] } });
const CHANGE = ownOffer({ name: 'calendar_change_event', readOnly: false, description: 'Asks to change an event. What you leave out stays as it is.', inputSchema: { type: 'object', properties: { calendar: CALENDAR_FIELD, event: EVENT_FIELD, ...FIELDS }, required: ['event'] } });
const DELETE = ownOffer({
  name: 'calendar_delete_event', readOnly: false, description: 'Asks to delete an event.', inputSchema: { type: 'object', properties: { calendar: CALENDAR_FIELD, event: EVENT_FIELD, tellGuests: FIELDS.tellGuests }, required: ['event'] },
});

interface Fields { title?: string; start?: string; end?: string; timeZone?: string; location?: string; description?: string; guests?: readonly string[] }

function fieldsOf(args: Args): Fields {
  const fields: Fields = {};
  const set = <K extends 'title' | 'start' | 'end' | 'timeZone' | 'location' | 'description'>(name: K, max: number, pattern?: RegExp): void => {
    // An empty text takes a place or a description away.
    if (args[name] === '' && (name === 'location' || name === 'description')) fields[name] = '';
    else if (args[name] !== undefined) fields[name] = textOf(args, name, max, pattern);
  };
  set('title', 1_000, ONE_LINE);
  set('start', 40, WHEN);
  set('end', 40, WHEN);
  set('timeZone', 64, ZONE);
  set('location', 1_000, ONE_LINE);
  set('description', TEXT_MAX);
  if (args['guests'] !== undefined) fields.guests = textsOf(args, 'guests', GUESTS_MAX, ADDRESS);
  return fields;
}

const tellsGuests = (args: Args): boolean => {
  const tell = args['tellGuests'] ?? false;
  if (typeof tell !== 'boolean') throw new AppRefusal('invalid-arguments');
  return tell;
};

const whenOf = (moment: string, timeZone: string | undefined): When => (DAY.test(moment) ? { date: moment } : { dateTime: moment, ...(timeZone === undefined ? {} : { timeZone }) });
function checkTimes(start: string, end: string): void {
  if (DAY.test(start) !== DAY.test(end) || !(Date.parse(end) > Date.parse(start))) throw new AppRefusal('invalid-arguments');
}

/** The event with the changes, as Google wants it. What a bot cannot name stays as it is. */
function changed(event: CalendarEvent, fields: Fields): CalendarEvent {
  const { title, start, end, timeZone, location, description, guests } = fields;
  return {
    ...event,
    ...(title === undefined ? {} : { summary: title }), ...(location === undefined ? {} : { location }), ...(description === undefined ? {} : { description }),
    ...(start === undefined ? {} : { start: whenOf(start, timeZone ?? event.start?.timeZone) }), ...(end === undefined ? {} : { end: whenOf(end, timeZone ?? event.end?.timeZone) }),
    // A guest who stays keeps their answer.
    ...(guests === undefined ? {} : { attendees: guests.map((email) => event.attendees?.find((known) => known.email?.toLowerCase() === email.toLowerCase()) ?? { email }) }),
  };
}

const reads = async (at: GoogleAt, operation: string, args: Args): Promise<string | null> => {
  if (operation === GET.name) return asText(facts(await getEvent(at, calendarOf(at, only(args, ['calendar', 'event'])), args)));
  if (operation !== LIST.name) return null;
  const calendar = calendarOf(at, only(args, ['calendar', 'from', 'to', 'query']));
  const [from, to] = [textOf(args, 'from', 40, MOMENT), textOf(args, 'to', 40, MOMENT)];
  const events = await listEvents(at, calendar, from, to, maybeText(args, 'query', 300));
  return asText({ calendar, events: events.map(facts).map((event) => ({ ...event, description: cut(event.description, 1_000) })) });
};

const limits: GoogleWork['limits'] = async (at, value) => {
  const { app, google } = at;
  const input = objectWith(value, ['calendars', 'leadMinutes']);
  const { calendars, leadMinutes = app.limits.leadMinutes ?? MANAGED_BOT_APP_LEAD_MINUTES.usual } = input ?? {};
  const { min, max } = MANAGED_BOT_APP_LEAD_MINUTES;
  if (!Array.isArray(calendars) || calendars.length > MANAGED_BOT_APP_LIMIT_MAX || !calendars.every((id): id is string => typeof id === 'string' && CALENDAR_ID.test(id))) return { refused: answer(400, 'invalid-request', 'calendars must be ids of calendars, or primary. Google Calendar shows the id in the settings of the calendar.') };
  if (!Number.isSafeInteger(leadMinutes) || (leadMinutes as number) < min || (leadMinutes as number) > max) return { refused: answer(400, 'invalid-request', `leadMinutes must be a number from ${min} to ${max}`) };
  const added = [...new Set(calendars)].filter((id) => !(app.limits.calendars ?? []).includes(id));
  for (const id of added) {
    try {
      await google.json(app, `${eventsUrl(id)}?maxResults=1`);
    } catch (error) {
      if (!(error instanceof GoogleError && (error.code === 'missing' || error.code === 'refused'))) throw error;
      return { refused: answer(409, 'unknown-calendar', `This account owns no calendar ${id}. A bot reaches only calendars that the account owns.`) };
    }
  }
  return { patch: { limits: { calendars: [...new Set(calendars)], leadMinutes: leadMinutes as number }, widened: added.length > 0 } };
};

const test: GoogleWork['test'] = async (at) => {
  const calendars = at.app.limits.calendars ?? [];
  // Without a calendar nothing else would ask Google whether the sign-in works. The answer holds no event.
  if (calendars.length === 0) await at.google.json(at.app, `${eventsUrl('primary')}?maxResults=1&fields=kind`);
  let count = 0;
  for (const calendar of calendars) count += (await listEvents(at, calendar, new Date(at.nowMs).toISOString(), new Date(at.nowMs + 86_400_000).toISOString(), null)).length;
  return `The sign-in works. ${calendars.length === 0 ? 'No calendar is chosen, so the bot can read nothing yet.' : `There ${count === 1 ? 'is 1 event' : `are ${count} events`} in the chosen calendars in the next 24 hours.`}`;
};

export const googleCalendarRead: GoogleWork = {
  offers: [LIST, GET], prepare: async () => null, revision: async () => null, limits, test,
  call: async (at, operation, args) => await reads(at, operation, args) ?? '',
};

const WRITES: ReadonlyArray<ManagedBotOperationOffer> = [CREATE, CHANGE, DELETE];

export const googleCalendarWrite: GoogleWork = {
  offers: [LIST, GET, ...WRITES], limits, test,
  async prepare(at, operation, args) {
    if (!WRITES.some(({ name }) => name === operation)) return null;
    const calendar = calendarOf(at, args);
    const tellGuests = tellsGuests(args);
    if (operation === CREATE.name) {
      const fields = fieldsOf(only(args, ['calendar', 'tellGuests', ...Object.keys(FIELDS)]));
      if (fields.title === undefined || fields.start === undefined || fields.end === undefined) throw new AppRefusal('invalid-arguments');
      checkTimes(fields.start, fields.end);
      return { revision: null, args: { calendar, account: at.app.account, ...fields, guests: fields.guests ?? [], tellGuests } };
    }
    only(args, operation === DELETE.name ? ['calendar', 'event', 'tellGuests'] : ['calendar', 'event', 'tellGuests', ...Object.keys(FIELDS)]);
    const event = await getEvent(at, calendar, args);
    const before = shown(event);
    if (before.description.length > TEXT_MAX) throw new AppRefusal('too-large');
    const common = { calendar, account: at.app.account, event: event.id, before, tellGuests, ...(event.recurrence ? { series: 'This is the whole series: each of its meetings is changed.' } : {}) };
    if (operation === DELETE.name) return { revision: event.etag ?? null, args: common };
    const change = fieldsOf(args);
    const after = shown(changed(event, change));
    checkTimes(after.start, after.end);
    if (JSON.stringify(after) === JSON.stringify(before)) throw new AppRefusal('nothing-changed');
    return { revision: event.etag ?? null, args: { ...common, change, after } };
  },
  async revision(at, operation, args) {
    return operation === CHANGE.name || operation === DELETE.name ? (await getEvent(at, calendarOf(at, args), args)).etag ?? null : null;
  },
  async call(at, operation, args, effect) {
    const read = await reads(at, operation, args);
    if (read !== null) return read;
    const { app, google } = at;
    const calendar = calendarOf(at, args);
    const options = new URLSearchParams({ sendUpdates: tellsGuests(args) ? 'all' : 'none' });
    if (operation === CREATE.name) {
      const fields = fieldsOf(args);
      // Named after the step, so that the same step cannot make two.
      const id = hashOf(effect.id);
      await google.json(app, `${eventsUrl(calendar)}?${options}`, { method: 'POST', body: changed({ id }, fields) });
      return asText({ event: id, created: true });
    }
    const event = await getEvent(at, calendar, args);
    if (!event.etag || event.etag !== effect.revision) throw new GoogleError('changed');
    if (operation === DELETE.name) {
      await google.json(app, `${eventsUrl(calendar, event.id)}?${options}`, { method: 'DELETE', ifMatch: event.etag });
      return asText({ event: event.id, deleted: true });
    }
    // Without these two Google would drop a video link and the files of the event.
    options.set('conferenceDataVersion', '1');
    options.set('supportsAttachments', 'true');
    await google.json(app, `${eventsUrl(calendar, event.id)}?${options}`, { method: 'PUT', ifMatch: event.etag, body: changed(event, fieldsOf(args['change'] as Args)) });
    return asText({ event: event.id, changed: true });
  },
};
