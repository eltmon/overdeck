/**
 * PAN-8199 WI-3: what a bot of another tool, or of another Overdeck, would bring along. See docs/managed-bots/library.md.
 *
 * It turns files into parts and a list of what stays behind. The texts are data: nothing in them is run, opened or asked. Only the
 * instructions, the memory, the texts of skills and the times of schedules are read. What could give a right (servers, accounts, people,
 * approvals, actions, projects) is named with the reason and goes no further.
 *
 * The layouts of OpenClaw, Hermes and OpenBot come from their public documentation. Each tool can change its own at any time, so a part
 * that is not as expected is listed as skipped.
 */
import { createHash } from 'node:crypto';

import {
  MANAGED_BOT_AVATARS,
  MANAGED_BOT_IMPORT_SOURCES,
  MANAGED_BOT_INSTRUCTIONS_MAX_BYTES,
  MANAGED_BOT_NAME_MAX,
  MANAGED_BOT_NOTE_MAX_BYTES,
  MANAGED_BOT_PORTABLE_FILE,
  MANAGED_BOT_PORTABLE_FORMAT,
  MANAGED_BOT_PORTABLE_VERSION,
  MANAGED_BOT_PURPOSE_MAX,
  MANAGED_BOT_RULE_INTERVAL_MAX,
  MANAGED_BOT_RULE_INTERVAL_MIN,
  MANAGED_BOT_RULE_NAME_MAX,
  MANAGED_BOT_RULE_TASK_MAX,
  type ManagedBotAvatar,
  type ManagedBotImportSkipped,
  type ManagedBotImportSource,
  type ManagedBotRuleSchedule,
  managedBotRuleWhen,
} from '@overdeck/contracts';
import { parse as parseYaml } from 'yaml';

import { validateRecurrence } from '../../../../lib/overdeck/conversation-schedule-recurrence.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { guarded, type ManagedBotImportFiles, ManagedBotImportRefusal } from './library-import-files.js';

export type ManagedBotImportContent =
  | { readonly kind: 'instructions' | 'note'; readonly text: string }
  | { readonly kind: 'skill'; readonly name: string; readonly description: string; readonly text: string }
  | { readonly kind: 'rule'; readonly name: string; readonly task: string; readonly trigger: ManagedBotRuleSchedule };

export interface ManagedBotImportedPart {
  /** The same for the same thing in the next import from this place. */
  readonly key: string;
  readonly title: string;
  readonly from: string;
  readonly says: string | null;
  readonly content: ManagedBotImportContent;
}

export interface ManagedBotImportRead {
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly agent: string | null;
  /** What an export says about where it is from. */
  readonly origin: string | null;
  readonly bot: { readonly name: string; readonly purpose: string; readonly avatar: ManagedBotAvatar };
  readonly parts: readonly ManagedBotImportedPart[];
  readonly skipped: readonly ManagedBotImportSkipped[];
  readonly fingerprint: string;
}

const NOTES_MAX = 100;
const SKILLS_MAX = 50;
const RULES_MAX = 50;
const SKILL_MAX_BYTES = 32_000;
const NAMES_SHOWN = 12;
const YEAR_MS = 365 * 86_400_000;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
/** They look like nothing, so a person who reads the preview would not see them: controls, marks without width, marks that turn the direction, tags. */
// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]|[\u{E0000}-\u{E0FFF}\u{1D173}-\u{1D17A}]/gu;

const WHY = {
  login: 'Files with logins and keys are never read. Connect accounts again in Overdeck.',
  settings: 'Settings of the other tool: its models, servers, accounts and addresses. Choose them again in Overdeck.',
  chats: 'Records of chats stay where they are.',
  database: 'A database can hold chats and logins, so it is not opened.',
  hook: 'Hooks are programs that run by themselves. Overdeck takes none over.',
  program: 'Files beside the text of a skill, such as programs, are not taken over.',
  old: 'It is about the old tool: its first start, its machine or its heartbeat.',
  other: 'An import takes instructions, memory, skills and schedules only.',
} as const;

const RIGHTS: Readonly<Record<string, string>> = {
  projects: 'Projects are chosen by you, not by the import.', project: 'Projects are chosen by you, not by the import.',
  tools: 'An import allows no tool.', mcp_servers: 'An import connects no server.', mcpServers: 'An import connects no server.', servers: 'An import connects no server.', endpoint: 'An import opens no address.', remote_agent_id: 'An import opens no address.',
  accounts: 'An import connects no account.', credentials: WHY.login, tokens: WHY.login, grants: 'An import gives nobody a right.', members: 'An import gives nobody a right.', approvals: 'An import approves nothing.',
  permissions: 'An import gives no right.', actions: 'What a rule may do is decided by you, after the import.', destination: 'The answers come to a chat with you, and to no other place.', deliver: 'The answers come to a chat with you, and to no other place.',
  delivery: 'The answers come to a chat with you, and to no other place.', webhook: 'An import opens no address.', webhooks: 'An import opens no address.', model: 'The model is chosen by you, not by the import.', runtime: 'The model is chosen by you, not by the import.',
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const objectOf = (value: unknown): Readonly<Record<string, unknown>> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const listOf = (value: unknown, ...names: readonly string[]): readonly unknown[] => {
  if (Array.isArray(value)) return value;
  const inside = names.map((name) => objectOf(value)?.[name]).find(Array.isArray);
  return inside ?? [];
};
const oneLine = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max).trim();
const looksSecret = (text: string): boolean => redactSensitiveText(text) !== text;

/** Collects the parts and what is left out of one source. */
function collector(files: ManagedBotImportFiles, nowMs: number, timeZone: string) {
  const parts: ManagedBotImportedPart[] = [];
  const skipped: ManagedBotImportSkipped[] = [];
  const used = new Map<string, string>();
  const keys = new Set<string>();
  const counts = { note: 0, skill: 0, rule: 0, instructions: 0 };

  const skip = (what: string, why: string): void => {
    const named = oneLine(what.replace(UNSEEN, ''), 600);
    skipped.push({ what: looksSecret(named) ? 'An entry with a secret in its name' : named, why });
  };
  const read = async (path: string): Promise<string> => {
    const text = await guarded(() => files.read(path));
    used.set(path, sha256(text));
    return text;
  };
  const readIf = async (path: string): Promise<string | null> => (files.paths.includes(path) ? read(path) : null);

  /** The text without what a person cannot see and without lines that look like a secret. Null when nothing is left. */
  function clean(raw: string, from: string): string | null {
    const unix = raw.replace(/\r\n?/g, '\n');
    const seen = unix.replace(UNSEEN, '');
    if (seen !== unix) skip(from, 'Invisible characters were taken out, because a text must be what it looks like.');
    const lines = seen.split('\n');
    const kept = lines.filter((line) => !looksSecret(line));
    if (kept.length < lines.length) skip(from, `${lines.length - kept.length === 1 ? 'One line looks' : `${lines.length - kept.length} lines look`} like a password, a token or a key, so it is left out.`);
    const text = kept.join('\n').trim();
    if (!looksSecret(text)) return text === '' ? null : text;
    skip(from, 'It looks like it holds a password, a token or a key.');
    return null;
  }

  function add(key: string, title: string, from: string, says: string | null, content: ManagedBotImportContent): void {
    let own = key;
    for (let next = 2; keys.has(own); next += 1) own = `${key}#${next}`;
    keys.add(own);
    parts.push({ key: own, title: oneLine(title, 100) || from, from, says, content });
  }

  const collect = {
    parts, skipped, used, skip, read, readIf,

    json(text: string, from: string): unknown {
      try {
        return JSON.parse(text);
      } catch {
        skip(from, 'It is not valid JSON.');
        return null;
      }
    },

    yaml(text: string, from: string): unknown {
      try {
        // No tags and few repeated parts, so that a small file cannot become a big one.
        return parseYaml(text, { schema: 'core', maxAliasCount: 20, logLevel: 'silent' });
      } catch {
        skip(from, 'It is not valid YAML.');
        return null;
      }
    },

    instructions(texts: readonly { readonly from: string; readonly text: string }[]): void {
      const taken: { from: string; text: string }[] = [];
      for (const { from, text } of texts) {
        const own = clean(text, from);
        if (own === null) continue;
        if (Buffer.byteLength([...taken.map((entry) => entry.text), own].join('\n\n')) > MANAGED_BOT_INSTRUCTIONS_MAX_BYTES) {
          skip(from, `The instructions of a bot can have ${MANAGED_BOT_INSTRUCTIONS_MAX_BYTES} bytes, and this is longer. Shorten the file, or write the instructions in Overdeck.`);
        } else taken.push({ from, text: own });
      }
      if (taken.length > 0) add('instructions', 'Instructions', taken.map(({ from }) => from).join(', '), 'Every session of the bot is told this. Read all of it.', { kind: 'instructions', text: taken.map(({ text }) => text).join('\n\n') });
    },

    /** One note for each section, so that a later change touches one note. `isOne`: it is one note already. */
    notes(text: string, from: string, isOne = false): void {
      const own = clean(text, from);
      if (own === null) return;
      const sections = isOne ? [own] : /^§$/m.test(own) ? own.split(/^§$/m) : own.split(/^(?=#{1,3} )/m);
      for (const section of sections.map((entry) => entry.trim())) {
        const [first = '', ...rest] = section.split('\n');
        const heading = /^#{1,3} (.+)$/.exec(first)?.[1];
        if (section === '' || (heading !== undefined && rest.join('').trim() === '')) continue;
        for (const piece of pieces(section)) {
          if (counts.note >= NOTES_MAX) {
            skip(`More of ${from}`, `One import takes ${NOTES_MAX} notes.`);
            return;
          }
          counts.note += 1;
          add(`note:${from}:${heading ?? sha256(piece).slice(0, 16)}`, heading ?? piece, from, null, { kind: 'note', text: piece });
        }
      }
    },

    skill(name: string, description: string, raw: string, from: string): void {
      if (!SKILL_NAME.test(name)) return skip(from, 'The name of this skill cannot be used here.');
      if (counts.skill >= SKILLS_MAX) return skip(from, `One import takes ${SKILLS_MAX} skills.`);
      const text = clean(raw, from);
      if (text === null) return;
      if (Buffer.byteLength(text) > SKILL_MAX_BYTES) return skip(from, `The text of a skill can have ${SKILL_MAX_BYTES / 1_000} kB here.`);
      counts.skill += 1;
      const about = oneLine(description.replace(UNSEEN, ''), 500);
      add(`skill:${name}`, name, from, 'The bot does not get it yet. It waits until you have read it once more and accepted it. No program in it can run.', { kind: 'skill', name, description: looksSecret(about) ? '' : about, text });
    },

    rule(id: string, title: string, task: string, schedule: ManagedBotRuleSchedule | string, from: string, wasOn: boolean): void {
      const name = oneLine(title.replace(UNSEEN, ''), MANAGED_BOT_RULE_NAME_MAX) || oneLine(task.replace(UNSEEN, ''), 60);
      const what = `Schedule: ${name || id}`;
      if (typeof schedule === 'string') return skip(what, schedule);
      if (counts.rule >= RULES_MAX) return skip(what, `One import takes ${RULES_MAX} schedules.`);
      if (looksSecret(task) || looksSecret(name)) return skip(what, 'It looks like it holds a password, a token or a key.');
      const own = clean(task, what);
      if (own === null) return skip(what, 'It has no task in words.');
      if (own.length > MANAGED_BOT_RULE_TASK_MAX) return skip(what, `A task can have ${MANAGED_BOT_RULE_TASK_MAX} characters.`);
      const problem = scheduleProblem(schedule, nowMs);
      if (problem) return skip(what, problem);
      counts.rule += 1;
      add(`rule:${id || name}`, name, from, `${wasOn ? 'It was switched on there. ' : ''}Here it is a draft and does nothing before you switch it on.`, { kind: 'rule', name, task: own, trigger: schedule });
    },

    /** Names what gives a right, or what nobody here knows. */
    leaveOut(entry: Readonly<Record<string, unknown>>, known: readonly string[], of: string): void {
      const byReason = new Map<string, string[]>();
      for (const [name, value] of Object.entries(entry)) {
        if (known.includes(name) || value === null || value === false || (Array.isArray(value) && value.length === 0)) continue;
        const why = RIGHTS[name] ?? 'Overdeck does not know this entry.';
        byReason.set(why, [...byReason.get(why) ?? [], name]);
      }
      for (const [why, names] of byReason) skip(`${of}: ${names.slice(0, NAMES_SHOWN).join(', ')}`, why);
    },

    zone: (value: unknown): string => textOf(value) || timeZone,
  };
  return collect;
}
type Collector = ReturnType<typeof collector>;

function pieces(section: string): string[] {
  const made: string[] = [];
  let now = '';
  for (const line of section.split('\n')) {
    // One long line is cut between characters, never inside of one.
    for (let rest = line; ;) {
      const next = now === '' ? rest : `${now}\n${rest}`;
      if (Buffer.byteLength(next) <= MANAGED_BOT_NOTE_MAX_BYTES) {
        now = next;
        break;
      }
      if (now !== '') {
        made.push(now);
        now = '';
        continue;
      }
      const cut = Buffer.from(rest).subarray(0, MANAGED_BOT_NOTE_MAX_BYTES).toString('utf8').replace(/\uFFFD$/, '');
      made.push(cut);
      rest = rest.slice(cut.length);
    }
  }
  return [...made, now].map((piece) => piece.trim()).filter((piece) => piece !== '');
}

function scheduleProblem(schedule: ManagedBotRuleSchedule, nowMs: number): string | null {
  switch (schedule.kind) {
    case 'once': {
      const at = Date.parse(schedule.at);
      return !(at > nowMs) ? 'Its time is over.' : at > nowMs + YEAR_MS ? 'Its time is more than a year away.' : null;
    }
    case 'interval':
      return Number.isSafeInteger(schedule.minutes) && schedule.minutes >= MANAGED_BOT_RULE_INTERVAL_MIN && schedule.minutes <= MANAGED_BOT_RULE_INTERVAL_MAX ? null : 'An interval lasts from an hour to a week here.';
    case 'cron': {
      const checked = validateRecurrence(schedule.cron, schedule.timeZone, new Date(nowMs));
      return checked.ok ? null : `Its time cannot be used here. ${oneLine(checked.error, 200)}`;
    }
  }
}

const UNIT_MINUTES: Readonly<Record<string, number>> = { m: 1, h: 60, d: 1_440, w: 10_080 };
const NO_TIME = 'Its time is not written in a way that Overdeck knows.';

/** A time as these tools write one: a cron, `every 2h`, a moment, or an object that names its kind. */
function scheduleOf(value: unknown, zone: string): ManagedBotRuleSchedule | string {
  const entry = objectOf(value);
  if (entry) {
    const own = textOf(entry['tz']) || textOf(entry['timezone']) || zone;
    const everyMs = entry['everyMs'];
    if (typeof everyMs === 'number') return { kind: 'interval', minutes: everyMs / 60_000 };
    const atMs = entry['atMs'];
    if (typeof atMs === 'number' && Number.isFinite(atMs) && Math.abs(atMs) < 8.64e15) return { kind: 'once', at: new Date(atMs).toISOString() };
    const every = textOf(entry['every']);
    if (every) return scheduleOf(`every ${every}`, own);
    return scheduleOf(textOf(entry['expr']) || textOf(entry['cron']) || textOf(entry['at']), own);
  }
  const text = textOf(value).trim().replace(/\s+/g, ' ');
  const every = /^every (\d{1,6}) ?([mhdw])$/i.exec(text);
  if (every) return { kind: 'interval', minutes: Number(every[1]) * UNIT_MINUTES[every[2]!.toLowerCase()]! };
  // Without an offset nobody can tell which moment is meant.
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(text) && !Number.isNaN(Date.parse(text))) return { kind: 'once', at: new Date(text).toISOString() };
  return /^[\d*]\S*(?: \S+){4}$/.test(text) ? { kind: 'cron', cron: text, timeZone: zone } : NO_TIME;
}

/** `cron/jobs.json` of OpenClaw and Hermes. */
async function readJobs(collect: Collector, path: string): Promise<void> {
  const text = await collect.readIf(path);
  if (text === null) return;
  for (const value of listOf(collect.json(text, path), 'jobs')) {
    const job = objectOf(value);
    if (!job) continue;
    const payload = objectOf(job['payload']) ?? job;
    const name = textOf(job['name']);
    const task = textOf(payload['message']) || textOf(payload['text']) || textOf(job['prompt']);
    const runs = ['command', 'script', 'argv'].some((field) => payload[field] || job[field]) || ['command', 'script'].includes(textOf(payload['kind']));
    const what = `Schedule: ${name || textOf(job['id'])}`;
    if (runs) collect.skip(what, 'It runs a command, and a bot here has no shell.');
    else collect.rule(textOf(job['id']), name, task, scheduleOf(job['schedule'], collect.zone(job['timezone'])), path, job['enabled'] !== false);
    const to = job['deliver'] ?? objectOf(job['delivery'])?.['to'] ?? objectOf(job['delivery'])?.['webhook'];
    if (to && to !== 'local' && to !== 'origin') collect.skip(what, RIGHTS['delivery']!);
  }
}

/** Every `SKILL.md` below `skills`. */
async function readSkills(collect: Collector, files: ManagedBotImportFiles, base: string, bundled: ReadonlySet<string>): Promise<void> {
  const own = files.paths.filter((path) => path.startsWith(`${base}skills/`) && path.endsWith('/SKILL.md'));
  for (const path of own) {
    const dir = path.slice(0, -'SKILL.md'.length);
    const folder = dir.split('/').at(-2)!;
    if (bundled.has(folder)) {
      collect.skip(path, 'This skill came with the other tool and is not your own.');
      continue;
    }
    const raw = (await collect.read(path)).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const head = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw);
    const about = (head && objectOf(collect.yaml(head[1]!, path))) ?? {};
    const name = textOf(about['name']);
    collect.skill(SKILL_NAME.test(name) ? name : folder, textOf(about['description']), head ? raw.slice(head[0].length) : raw, path);
    collect.leaveOut(about, ['name', 'description', 'version', 'author', 'license', 'metadata', 'tags', 'homepage'], `Skill ${folder}`);
  }
}

interface Source {
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly agent: string | null;
  readonly origin?: string;
  readonly name: string;
  readonly purpose: string;
  readonly avatar?: unknown;
}
/** The `Name:` of an IDENTITY.md. Each line alone and with no two parts that match the same signs, so a file made for it takes no longer than another. */
function namedIn(identity: string): string {
  for (const line of identity.split(/[\r\n\u2028\u2029]+/)) {
    const name = /^[^\w:]*name[^\w:]*:\W*(\w.*)$/i.exec(line)?.[1];
    if (name) return name.replace(/[*_`]/g, '');
  }
  return '';
}

const ONE: Pick<Source, 'agents' | 'agent'> = { agents: [], agent: null };

async function readOpenClaw(collect: Collector, files: ManagedBotImportFiles): Promise<Source> {
  // Its home keeps the files of the bot in `workspace`. A person can name either.
  const base = files.paths.some((path) => path === 'SOUL.md' || path === 'AGENTS.md') ? '' : 'workspace/';
  const identity = await collect.readIf(`${base}IDENTITY.md`);
  const texts = [{ from: `${base}IDENTITY.md`, text: identity }, ...await Promise.all(['SOUL.md', 'AGENTS.md'].map(async (file) => ({ from: base + file, text: await collect.readIf(base + file) })))];
  collect.instructions(texts.flatMap(({ from, text }) => (text === null ? [] : [{ from, text }])));
  for (const file of ['USER.md', 'MEMORY.md']) {
    const text = await collect.readIf(base + file);
    if (text !== null) collect.notes(text, base + file);
  }
  await readSkills(collect, files, base, new Set());
  await readJobs(collect, 'cron/jobs.json');
  return { ...ONE, name: namedIn(identity ?? ''), purpose: '' };
}

async function readHermes(collect: Collector, files: ManagedBotImportFiles): Promise<Source> {
  const texts = await Promise.all(['SOUL.md', 'AGENTS.md'].map(async (from) => ({ from, text: await collect.readIf(from) })));
  collect.instructions(texts.flatMap(({ from, text }) => (text === null ? [] : [{ from, text }])));
  for (const path of ['memories/USER.md', 'memories/MEMORY.md']) {
    const text = await collect.readIf(path);
    if (text !== null) collect.notes(text, path);
  }
  const bundled = await collect.readIf('skills/.bundled_manifest');
  await readSkills(collect, files, '', new Set((bundled ?? '').split('\n').map((line) => line.split(':')[0]!.trim()).filter((name) => name !== '')));
  await readJobs(collect, 'cron/jobs.json');
  return { ...ONE, name: '', purpose: '' };
}

async function readOpenBot(collect: Collector, files: ManagedBotImportFiles, agent: string | null): Promise<Source> {
  const entries: { from: string; entry: Readonly<Record<string, unknown>> }[] = [];
  for (const path of files.paths.filter((name) => /^(?:agents|agents\/[^/]+)\.ya?ml$/.test(name))) {
    const value = collect.yaml(await collect.read(path), path);
    const found = objectOf(value)?.['agents'] === undefined ? [value] : listOf(value, 'agents');
    for (const one of found) {
      const entry = objectOf(one);
      if (entry && textOf(entry['id'])) entries.push({ from: path, entry });
    }
  }
  const agents = entries.map(({ entry }) => ({ id: textOf(entry['id']), name: oneLine(textOf(entry['name']) || textOf(entry['id']), MANAGED_BOT_NAME_MAX) }));
  const chosen = agent === null ? entries[0] : entries.find(({ entry }) => entry['id'] === agent);
  if (!chosen) throw new ManagedBotImportRefusal('not-readable', agent === null ? 'There is no bot in this folder: agents.yaml names none.' : 'There is no such bot in this folder.');
  const { from, entry } = chosen;
  const id = textOf(entry['id']);
  collect.instructions([{ from, text: textOf(entry['system_prompt']) }]);
  collect.leaveOut(entry, ['id', 'name', 'title', 'role_description', 'system_prompt', 'skills', 'avatar_seed', 'type'], id);

  const isIts = (value: Readonly<Record<string, unknown>>): boolean => [undefined, null, id].includes((value['botId'] ?? value['formedByBotId']) as string | null | undefined);
  const memories = await collect.readIf('memories.json');
  if (memories !== null) {
    const own = listOf(collect.json(memories, 'memories.json'), 'memories', 'items').map(objectOf).filter((value) => value !== null && value['enabled'] !== false && isIts(value));
    for (const value of own) collect.notes(textOf(value!['content']), 'memories.json', true);
  }
  const wanted = Array.isArray(entry['skills']) ? entry['skills'] : [];
  const skills = await collect.readIf('skills.yaml');
  const known = skills === null ? [] : listOf(collect.yaml(skills, 'skills.yaml'), 'skills').map(objectOf);
  for (const slug of wanted.filter((name) => typeof name === 'string')) {
    const skill = known.find((value) => value?.['slug'] === slug);
    if (!skill) collect.skip(`Skill ${slug}`, 'Its text is not in this folder.');
    else {
      collect.skill(slug, textOf(skill['summary']) || textOf(skill['title']), textOf(skill['instructions']), 'skills.yaml');
      collect.leaveOut(skill, ['slug', 'title', 'summary', 'instructions'], `Skill ${slug}`);
    }
  }
  const routines = await collect.readIf('routines.json');
  if (routines !== null) {
    for (const value of listOf(collect.json(routines, 'routines.json'), 'routines', 'items')) {
      const routine = objectOf(value);
      if (routine && isIts(routine)) collect.rule(textOf(routine['id']), textOf(routine['title']), textOf(routine['instruction']), scheduleOf(routine['cron'], collect.zone(routine['timezone'])), 'routines.json', routine['enabled'] !== false);
    }
  }
  return { agents: agents.length > 1 ? agents : [], agent: id, name: textOf(entry['name']), purpose: textOf(entry['role_description']) || textOf(entry['title']) };
}

async function readOverdeck(collect: Collector): Promise<Source> {
  const text = await collect.readIf(MANAGED_BOT_PORTABLE_FILE);
  const file = text === null ? null : objectOf(collect.json(text, MANAGED_BOT_PORTABLE_FILE));
  if (file?.['format'] !== MANAGED_BOT_PORTABLE_FORMAT) throw new ManagedBotImportRefusal('not-readable', `There is no export of a bot here. Overdeck looks for ${MANAGED_BOT_PORTABLE_FILE}.`);
  if (file['version'] !== MANAGED_BOT_PORTABLE_VERSION) throw new ManagedBotImportRefusal('not-readable', 'This export has a version that this Overdeck does not know. Update Overdeck, then try again.');
  const bot = objectOf(file['bot']) ?? {};
  collect.leaveOut(file, ['format', 'version', 'origin', 'bot', 'instructions', 'notes', 'skills', 'rules'], 'The export');
  collect.leaveOut(bot, ['name', 'purpose', 'avatar'], 'The bot');
  const from = MANAGED_BOT_PORTABLE_FILE;
  if (textOf(file['instructions'])) collect.instructions([{ from, text: textOf(file['instructions']) }]);
  for (const note of listOf(file['notes'])) collect.notes(textOf(note), from, true);
  for (const skill of listOf(file['skills']).map(objectOf)) {
    if (!skill) continue;
    collect.skill(textOf(skill['name']), textOf(skill['description']), textOf(skill['text']), from);
    collect.leaveOut(skill, ['name', 'description', 'text'], `Skill ${textOf(skill['name'])}`);
  }
  for (const rule of listOf(file['rules']).map(objectOf)) {
    if (!rule) continue;
    const schedule = objectOf(rule['schedule']) ?? {};
    const minutes = schedule['minutes'];
    const name = textOf(rule['name']);
    const when = schedule['kind'] === 'interval' ? (typeof minutes === 'number' ? { kind: 'interval' as const, minutes } : NO_TIME)
      : schedule['kind'] === 'once' ? scheduleOf(textOf(schedule['at']), 'UTC') : schedule['kind'] === 'cron' ? scheduleOf(textOf(schedule['cron']), collect.zone(schedule['timeZone'])) : NO_TIME;
    collect.rule(name, name, textOf(rule['task']), when, from, rule['enabled'] === true);
    collect.leaveOut(rule, ['name', 'task', 'schedule', 'enabled'], `Schedule: ${name}`);
  }
  return { ...ONE, origin: textOf(file['origin']).slice(0, 100), name: textOf(bot['name']), purpose: textOf(bot['purpose']), avatar: bot['avatar'] };
}

/** Why a file that nobody read stays behind. */
function reasonFor(path: string): string {
  const name = path.toLowerCase();
  if (/(^|\/)(?:\.env[^/]*|auth[^/]*\.json|credentials(?:\/|\.)|mcp-tokens\/|[^/]*(?:secret|token)[^/]*$)|\.(?:pem|key|p12)$/.test(name)) return WHY.login;
  if (/(^|\/)hooks\//.test(name)) return WHY.hook;
  if (/(^|\/)(?:sessions|logs?|runs|output|state)\/|\.jsonl$|(^|\/)memory\//.test(name)) return WHY.chats;
  if (/\.(?:db|sqlite3?)(?:-wal|-shm)?$/.test(name)) return WHY.database;
  if (/(^|\/)skills\//.test(name)) return WHY.program;
  if (/(^|\/)(?:tools|heartbeat|bootstrap|boot)\.md$/.test(name)) return WHY.old;
  return /\.(?:ya?ml|json|toml)$/.test(name) ? WHY.settings : WHY.other;
}

/** What the source would bring for one bot. Throws `ManagedBotImportRefusal`. */
export async function readManagedBotImport(source: ManagedBotImportSource, files: ManagedBotImportFiles, agent: string | null, { nowMs, timeZone }: { readonly nowMs: number; readonly timeZone: string }): Promise<ManagedBotImportRead> {
  const collect = collector(files, nowMs, timeZone);
  const found = source === 'openclaw' ? await readOpenClaw(collect, files) : source === 'hermes' ? await readHermes(collect, files) : source === 'openbot' ? await readOpenBot(collect, files, agent) : await readOverdeck(collect);
  const label = MANAGED_BOT_IMPORT_SOURCES[source];
  if (collect.parts.length === 0) throw new ManagedBotImportRefusal('not-readable', `Overdeck found nothing of ${label} here that it can take over.`);

  const left = new Map<string, string[]>();
  for (const path of files.paths.filter((name) => !collect.used.has(name))) left.set(reasonFor(path), [...left.get(reasonFor(path)) ?? [], path]);
  for (const [why, paths] of left) collect.skip(`${paths.slice(0, NAMES_SHOWN).join(', ')}${paths.length > NAMES_SHOWN ? ` and ${paths.length - NAMES_SHOWN} more` : ''}`, why);

  const word = (text: string, max: number): string => {
    const own = oneLine(text.replace(UNSEEN, ''), max);
    return looksSecret(own) ? '' : own;
  };
  return {
    agents: found.agents, agent: found.agent, origin: found.origin ?? null,
    bot: {
      name: word(found.name, MANAGED_BOT_NAME_MAX) || `Bot from ${label}`, purpose: word(found.purpose, MANAGED_BOT_PURPOSE_MAX) || `Taken over from ${label}.`,
      avatar: MANAGED_BOT_AVATARS.find((avatar) => avatar === found.avatar) ?? 'bot',
    },
    parts: collect.parts, skipped: collect.skipped,
    fingerprint: sha256(JSON.stringify([source, found.agent, [...collect.used].sort(([a], [b]) => (a < b ? -1 : 1))])),
  };
}

/** A part as a person reads it. */
export function managedBotImportShown(content: ManagedBotImportContent): string {
  switch (content.kind) {
    case 'instructions': case 'note': return content.text;
    case 'skill': return content.description === '' ? content.text : `${content.description}\n\n${content.text}`;
    case 'rule': return `${content.name}\n${managedBotRuleWhen(content.trigger)}\n\n${content.task}`;
  }
}
