/**
 * PAN-8200: how one person arranged their bots. It holds the ids of what the person put somewhere, and it gives nobody access to any
 * of them: each list of bots, rooms and clients is asked for on its own, and a place whose bot is gone is not shown.
 */
import { MANAGED_BOT_AVATARS, type ManagedBotAvatar } from "./managed-bots"

export const MANAGED_BOT_LAYOUT_MAX_FOLDERS = 100
export const MANAGED_BOT_LAYOUT_MAX_PLACES = 2_000
export const MANAGED_BOT_FOLDER_NAME_MAX = 60
const KEY_MAX = 200

/** `bot:<id>`, `client:<OAuth client id>`, `room:<computer>/<id>` or `folder:<id>`. */
export type ManagedBotPlaceKey = `${"bot" | "client" | "room" | "folder"}:${string}`

/** One of the avatars of bots, or one emoji. Never an address, so a list of bots loads nothing. */
export type ManagedBotIcon = ManagedBotAvatar | (string & {})

export interface ManagedBotFolder {
  readonly id: string
  readonly name: string
  readonly icon: ManagedBotIcon | null
  readonly isFolded: boolean
}

export interface ManagedBotPlace {
  readonly key: ManagedBotPlaceKey
  /** The folder it is in; null for none. A folder is in none. */
  readonly folder: string | null
  /** Shown to this person instead of the icon it has. */
  readonly icon: ManagedBotIcon | null
}

export interface ManagedBotLayout {
  readonly folders: readonly ManagedBotFolder[]
  /** In their order. What is not in here comes after them. */
  readonly places: readonly ManagedBotPlace[]
  /** In their order. A pinned bot stays in its folder as well. */
  readonly pins: readonly ManagedBotPlaceKey[]
}

/** `GET /api/managed-bots/layout`, and the answer of a change. Revision 0: nothing was saved yet. */
export interface ManagedBotLayoutView {
  readonly layout: ManagedBotLayout
  readonly revision: number
}

export const EMPTY_MANAGED_BOT_LAYOUT: ManagedBotLayout = { folders: [], places: [], pins: [] }

const PLACE_KEY = /^(?:bot|client|room|folder):[^\s\p{C}]+$/u
const FOLDER_ID = /^[A-Za-z0-9_-]{8,100}$/
const EMOJI = /^(?:\p{RI}\p{RI}|[0-9#*]\ufe0f?\u20e3|\p{Extended_Pictographic}[\p{M}\p{Emoji_Modifier}\ufe0f]*(?:\u200d\p{Extended_Pictographic}[\p{M}\p{Emoji_Modifier}\ufe0f]*)*)$/u

export function isManagedBotIcon(value: unknown): value is ManagedBotIcon {
  return typeof value === "string" && value.length <= 32 && ((MANAGED_BOT_AVATARS as readonly string[]).includes(value) || EMOJI.test(value))
}

/** A name on one line, without characters that hide or reorder text. */
export const isManagedBotFolderName = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= MANAGED_BOT_FOLDER_NAME_MAX && !/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value)

const fieldsOf = (value: unknown, fields: readonly string[]): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key)) ? value as Record<string, unknown> : null

const isKey = (value: unknown): value is ManagedBotPlaceKey => typeof value === "string" && value.length <= KEY_MAX && PLACE_KEY.test(value)

/** The layout, or what is wrong with it. */
export function parseManagedBotLayout(value: unknown): ManagedBotLayout | string {
  const input = fieldsOf(value, ["folders", "places", "pins"])
  if (!input || !Array.isArray(input.folders) || !Array.isArray(input.places) || !Array.isArray(input.pins)) return "a layout has exactly these lists: folders, places, pins"
  if (input.folders.length > MANAGED_BOT_LAYOUT_MAX_FOLDERS) return `a layout has at most ${MANAGED_BOT_LAYOUT_MAX_FOLDERS} folders`
  if (input.places.length > MANAGED_BOT_LAYOUT_MAX_PLACES || input.pins.length > MANAGED_BOT_LAYOUT_MAX_PLACES) return `a layout has at most ${MANAGED_BOT_LAYOUT_MAX_PLACES} places`
  const folders: ManagedBotFolder[] = []
  for (const entry of input.folders) {
    const folder = fieldsOf(entry, ["id", "name", "icon", "isFolded"])
    if (!folder || typeof folder.id !== "string" || !FOLDER_ID.test(folder.id)) return "a folder needs an id of 8 to 100 letters, digits, hyphens or underscores"
    if (!isManagedBotFolderName(folder.name)) return `the name of a folder has 1 to ${MANAGED_BOT_FOLDER_NAME_MAX} characters on one line`
    if (folder.icon !== null && !isManagedBotIcon(folder.icon)) return "an icon is one of the avatars or one emoji"
    if (typeof folder.isFolded !== "boolean") return "isFolded is true or false"
    folders.push({ id: folder.id, name: folder.name.trim(), icon: folder.icon, isFolded: folder.isFolded })
  }
  const ids = new Set(folders.map(({ id }) => id))
  if (ids.size !== folders.length) return "two folders have the same id"
  const places: ManagedBotPlace[] = []
  for (const entry of input.places) {
    const place = fieldsOf(entry, ["key", "folder", "icon"])
    if (!place || !isKey(place.key)) return "a place names a bot, a client, a room or a folder"
    if (place.icon !== null && !isManagedBotIcon(place.icon)) return "an icon is one of the avatars or one emoji"
    if (place.folder !== null && (typeof place.folder !== "string" || !ids.has(place.folder))) return "a place names a folder that is not there"
    if (place.key.startsWith("folder:") && (place.folder !== null || !ids.has(place.key.slice(7)))) return "a folder cannot be in a folder"
    places.push({ key: place.key, folder: place.folder, icon: place.icon })
  }
  if (new Set(places.map(({ key }) => key)).size !== places.length) return "something has two places"
  if (!input.pins.every(isKey) || new Set(input.pins).size !== input.pins.length) return "pins name bots, clients, rooms and folders, each once"
  return { folders, places, pins: input.pins }
}

/**
 * How a bot works with the operator, unless a request says otherwise. None of it allows anything: a step that needs an approval still
 * needs it, a budget still holds, and a bot that adds no items adds none.
 */
export interface ManagedBotHabits {
  /** A message the operator sends while the bot works: it waits for its turn, or goes into the one that runs. */
  readonly steering: "wait" | "now"
  /** Whether Overdeck keeps an item for work that is sent to the bot. */
  readonly tracking: boolean
  /** Whether the bot may ask for workers for that work. */
  readonly delegation: boolean
}

/** Null leaves it to the computer, and there to Overdeck. */
export type ManagedBotHabitChoices = { readonly [Habit in keyof ManagedBotHabits]: ManagedBotHabits[Habit] | null }

export const MANAGED_BOT_HABITS: ManagedBotHabits = { steering: "wait", tracking: true, delegation: true }
export const NO_MANAGED_BOT_HABIT_CHOICES: ManagedBotHabitChoices = { steering: null, tracking: null, delegation: null }

/** `GET /api/managed-bots/habits?bot=<id>`. Without a bot, the choices are those of the computer. */
export interface ManagedBotHabitsView {
  readonly choices: ManagedBotHabitChoices
  /** 0 before the first change. */
  readonly revision: number
  /** What counts where `choices` says nothing. */
  readonly fallback: ManagedBotHabits
  /** What counts. */
  readonly habits: ManagedBotHabits
}

/** The first of `choices` that says something, and what Overdeck does without one. */
export function managedBotHabitsFrom(...choices: readonly ManagedBotHabitChoices[]): ManagedBotHabits {
  const first = <Habit extends keyof ManagedBotHabits>(habit: Habit): ManagedBotHabits[Habit] =>
    (choices.find((choice) => choice[habit] !== null)?.[habit] ?? MANAGED_BOT_HABITS[habit]) as ManagedBotHabits[Habit]
  return { steering: first("steering"), tracking: first("tracking"), delegation: first("delegation") }
}

/** Null when it is not one. */
export function parseManagedBotHabitChoices(value: unknown): ManagedBotHabitChoices | null {
  if (typeof value !== "object" || value === null || Object.keys(value).sort().join() !== "delegation,steering,tracking") return null
  const { steering, tracking, delegation } = value as Record<string, unknown>
  const isSwitch = (entry: unknown): entry is boolean | null => entry === null || typeof entry === "boolean"
  return (steering === null || steering === "wait" || steering === "now") && isSwitch(tracking) && isSwitch(delegation) ? { steering, tracking, delegation } : null
}
