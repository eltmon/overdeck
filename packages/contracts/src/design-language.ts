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
} as const satisfies Record<string, DesignLanguageInfo>

export type DesignLanguage = keyof typeof DESIGN_LANGUAGES
export const DESIGN_LANGUAGE_IDS = Object.keys(DESIGN_LANGUAGES) as DesignLanguage[]
export const DEFAULT_DESIGN_LANGUAGE: DesignLanguage = "broadsheet"

export function isDesignLanguage(value: unknown): value is DesignLanguage {
  return typeof value === "string" && Object.hasOwn(DESIGN_LANGUAGES, value)
}

/** "must be one of broadsheet, ledger, blueprint", for every error message. */
export const DESIGN_LANGUAGE_RULE = `must be one of ${DESIGN_LANGUAGE_IDS.join(", ")}`

/** The theme's own terminal palette, only while the selected color theme is a built-in. */
export function designTerminalPalette(theme: { builtin: boolean; type: ColorThemeType }, id: DesignLanguage): TerminalPalette | undefined {
  const info: DesignLanguageInfo = DESIGN_LANGUAGES[id]
  return theme.builtin ? info.terminal?.[theme.type] : undefined
}
