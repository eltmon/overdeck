/**
 * Extension keyboard shortcuts (PAN-6048 D-23): Chrome reports a command's shortcut from
 * `chrome.commands.getAll()` as `Ctrl+Shift+Y` (Linux, Windows) or `⇧⌘Y` (macOS). This turns it
 * into a shortcut-registry spec (`lib/shortcuts/keys.ts`), so the pane can send `extensionCommand`
 * when the key is pressed inside it. A shortcut Chrome keeps for itself never reaches the page;
 * the Extensions menu shows it as `Not available in a browser tab`.
 */
const MODIFIER_WORDS: Readonly<Record<string, string>> = { Ctrl: 'Ctrl', Command: 'Meta', MacCtrl: 'Ctrl', Alt: 'Alt', Option: 'Alt', Shift: 'Shift' }
const MAC_SYMBOLS: Readonly<Record<string, string>> = { '⌘': 'Meta', '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' }
const KEY_NAMES: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Space: ' ',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
  '←': 'ArrowLeft',
  '→': 'ArrowRight',
}
const ORDER = ['Meta', 'Ctrl', 'Alt', 'Shift']

/** Chrome keeps these for itself; a page never receives them (project memory chrome-reserved-shortcuts). */
export const RESERVED_EXTENSION_SHORTCUT = /^(Ctrl|Command|MacCtrl)\+(Shift\+)?(N|T|W|[1-9])$/i

function keyOf(token: string): string | null {
  if (/^[A-Za-z0-9]$/.test(token)) return token.toUpperCase()
  if (/^F([1-9]|1[0-2])$/.test(token) || ['Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete'].includes(token)) return token
  if (token === ',' || token === '.') return token
  return KEY_NAMES[token] ?? null
}

/** The registry spec for a Chrome shortcut, or null when Overdeck cannot match it. */
export function chromeShortcutToSpec(shortcut: string): string | null {
  const trimmed = shortcut.trim()
  if (trimmed === '' || RESERVED_EXTENSION_SHORTCUT.test(trimmed)) return null
  const modifiers = new Set<string>()
  let key: string | null
  if (trimmed.includes('+') && trimmed.length > 1) {
    const parts = trimmed.split('+')
    for (const part of parts.slice(0, -1)) {
      const modifier = MODIFIER_WORDS[part]
      if (!modifier) return null
      modifiers.add(modifier)
    }
    key = keyOf(parts.at(-1)!)
  } else {
    const chars = [...trimmed]
    while (chars.length > 1 && MAC_SYMBOLS[chars[0]!]) modifiers.add(MAC_SYMBOLS[chars.shift()!]!)
    key = keyOf(chars.join(''))
  }
  // A command shortcut always has a modifier other than Shift (chrome.commands rules).
  if (key === null || [...modifiers].every((modifier) => modifier === 'Shift')) return null
  return [...ORDER.filter((modifier) => modifiers.has(modifier)), key].join('+')
}
