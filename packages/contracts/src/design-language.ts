// Dashboard themes (PAN-7134). In code a theme is a "design language"; the user
// sees "theme". This is the one list: config, API, dashboard and docs read it.
// The colors live in CSS under `[data-theme="<id>"]`. Pure TypeScript, with no
// Node or DOM imports, so the server, the CLI and the frontend can share it.

import type { TerminalPalette } from "./color-theme"

export interface DesignLanguageInfo {
  readonly name: string
  readonly description: string
  /** Used when the selected color theme is a built-in. Absent: the built-in's own palette. */
  readonly terminal?: { readonly light: TerminalPalette; readonly dark: TerminalPalette }
}

export const DESIGN_LANGUAGES = {
  broadsheet: { name: "Broadsheet", description: "The default. Warm grays and blue actions" },
  ledger: { name: "Ledger", description: "The classic dense monitoring style" },
  blueprint: { name: "Blueprint", description: "Navy header, white page, teal actions and mint selection" },
} as const satisfies Record<string, DesignLanguageInfo>

export type DesignLanguage = keyof typeof DESIGN_LANGUAGES
export const DESIGN_LANGUAGE_IDS = Object.keys(DESIGN_LANGUAGES) as DesignLanguage[]
export const DEFAULT_DESIGN_LANGUAGE: DesignLanguage = "broadsheet"

export function isDesignLanguage(value: unknown): value is DesignLanguage {
  return typeof value === "string" && Object.hasOwn(DESIGN_LANGUAGES, value)
}

/** "must be one of broadsheet, ledger, blueprint", for every error message. */
export const DESIGN_LANGUAGE_RULE = `must be one of ${DESIGN_LANGUAGE_IDS.join(", ")}`
