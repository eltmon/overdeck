// Dashboard themes (PAN-7134). In code a theme is a "design language"; the user
// sees "theme". This is the one list: config, API, dashboard and docs read it.
// The colors live in CSS under `[data-theme="<id>"]`. Pure TypeScript, with no
// Node or DOM imports, so the server, the CLI and the frontend can share it.

import type { ColorThemeType, TerminalPalette } from "./color-theme"

export interface DesignLanguageInfo {
  readonly name: string
  readonly description: string
  /** Used when the selected color theme is a built-in. Absent: the built-in's own palette. */
  readonly terminal?: { readonly light: TerminalPalette; readonly dark: TerminalPalette }
}

// Match the navigation, text and action colors in studio.css. Keep ANSI
// colors consistent across the five palettes so command output stays familiar.
function lightTerminal(background: string, foreground: string, cursor: string, selectionBackground: string): TerminalPalette {
  return {
    background, foreground, cursor, cursorAccent: background, selectionBackground,
    black: foreground, red: "#a82332", green: "#236539", yellow: "#854b08",
    blue: "#1646ac", magenta: "#812979", cyan: "#075c72", white: "#535965",
    brightBlack: "#5d6270", brightRed: "#bf2335", brightGreen: "#287338", brightYellow: "#955307",
    brightBlue: "#2057bd", brightMagenta: "#903597", brightCyan: "#086c80", brightWhite: "#394150",
  }
}

function darkTerminal(background: string, foreground: string, cursor: string, selectionBackground: string): TerminalPalette {
  return {
    background, foreground, cursor, cursorAccent: background, selectionBackground,
    black: background, red: "#ff8787", green: "#8ddd95", yellow: "#f5c86a",
    blue: "#83b9ff", magenta: "#da9bf5", cyan: "#6ed9e7", white: foreground,
    brightBlack: "#a1a6b4", brightRed: "#ffaba5", brightGreen: "#b1f6ab", brightYellow: "#ffe39d",
    brightBlue: "#a6d5ff", brightMagenta: "#eebeff", brightCyan: "#a2f5ff", brightWhite: "#ffffff",
  }
}

export const DESIGN_LANGUAGES = {
  broadsheet: { name: "Broadsheet", description: "The default. Warm grays and blue actions" },
  ledger: { name: "Ledger", description: "The classic dense monitoring style" },
  blueprint: {
    name: "Blueprint",
    description: "Navy header, white page, teal actions and mint selection",
    terminal: {
      light: {
        background: "#f3f7fa", foreground: "#162b3d", cursor: "#006b5b", cursorAccent: "#f3f7fa", selectionBackground: "#bfe5dc",
        black: "#162b3d", red: "#b91c1c", green: "#3a6b0a", yellow: "#92400e",
        blue: "#1d4ed8", magenta: "#7e22ce", cyan: "#0e6480", white: "#53697b",
        brightBlack: "#53697b", brightRed: "#c81e1e", brightGreen: "#417a0b", brightYellow: "#a34a0c",
        brightBlue: "#2563eb", brightMagenta: "#9333ea", brightCyan: "#0b7285", brightWhite: "#33495b",
      },
      dark: {
        background: "#0f1d28", foreground: "#e7eff4", cursor: "#86e6cd", cursorAccent: "#0f1d28", selectionBackground: "#1f5a51",
        black: "#0f1d28", red: "#f87171", green: "#a5dc68", yellow: "#fbbf24",
        blue: "#84b6ff", magenta: "#cf9dff", cyan: "#5cd5ec", white: "#c9d7e0",
        brightBlack: "#9bb0bf", brightRed: "#fca5a5", brightGreen: "#c1eb92", brightYellow: "#fcd34d",
        brightBlue: "#adcfff", brightMagenta: "#e0c2ff", brightCyan: "#94e5f5", brightWhite: "#ffffff",
      },
    },
  },
  graphite: {
    name: "Graphite",
    description: "Cool gray, crisp edges and blue actions",
    terminal: {
      light: lightTerminal("#f2f3f5", "#191c21", "#0057ac", "#bddbff"),
      dark: darkTerminal("#101113", "#f4f5f6", "#78bcff", "#264d72"),
    },
  },
  iris: {
    name: "Iris",
    description: "Lavender panels and violet actions",
    terminal: {
      light: lightTerminal("#f1effc", "#28243f", "#6035bf", "#d7cbfc"),
      dark: darkTerminal("#131121", "#f2eefe", "#c2a5ff", "#513b7b"),
    },
  },
  kelp: {
    name: "Kelp",
    description: "Evergreen header and sea glass selection",
    terminal: {
      light: lightTerminal("#eaf4ef", "#142f29", "#006455", "#acdfcb"),
      dark: darkTerminal("#0a1917", "#e0f5ed", "#6be3bf", "#175944"),
    },
  },
  kiln: {
    name: "Kiln",
    description: "Warm sand, copper actions and square badges",
    terminal: {
      light: lightTerminal("#f7efdf", "#392819", "#933911", "#f9d3ab"),
      dark: darkTerminal("#1b1511", "#f8ebd6", "#ffad70", "#67391f"),
    },
  },
  rosewood: {
    name: "Rosewood",
    description: "Rose surfaces and rounded berry controls",
    terminal: {
      light: lightTerminal("#f9eff2", "#402331", "#9c2153", "#fac2d9"),
      dark: darkTerminal("#1a1218", "#fdebf3", "#ff97c1", "#6e3050"),
    },
  },
} as const satisfies Record<string, DesignLanguageInfo>

export type DesignLanguage = keyof typeof DESIGN_LANGUAGES
export const DESIGN_LANGUAGE_IDS = Object.keys(DESIGN_LANGUAGES) as DesignLanguage[]
export const DEFAULT_DESIGN_LANGUAGE: DesignLanguage = "broadsheet"

export function isDesignLanguage(value: unknown): value is DesignLanguage {
  return typeof value === "string" && Object.hasOwn(DESIGN_LANGUAGES, value)
}

/** The body of `GET /api/phones/self/appearance` (PAN-7975): the computer's theme, and nothing else of its settings. */
export interface PhoneAppearanceResponse {
  readonly theme: DesignLanguage
}

/** The same list of valid choices for config and API errors. */
export const DESIGN_LANGUAGE_RULE = `must be one of ${DESIGN_LANGUAGE_IDS.join(", ")}`

/** The theme's own terminal palette, only while the selected color theme is a built-in. */
export function designTerminalPalette(theme: { builtin: boolean; type: ColorThemeType }, id: DesignLanguage): TerminalPalette | undefined {
  const info: DesignLanguageInfo = DESIGN_LANGUAGES[id]
  return theme.builtin ? info.terminal?.[theme.type] : undefined
}
