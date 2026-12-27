import { describe, expect, it } from "vitest"
import { BUILTIN_COLOR_THEMES } from "../color-theme"
import { DEFAULT_DESIGN_LANGUAGE, DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGE_RULE, DESIGN_LANGUAGES, designTerminalPalette, isDesignLanguage } from "../design-language"

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, blue] = [1, 3, 5].map((i) => {
      const value = Number.parseInt(hex.slice(i, i + 2), 16) / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    }) as [number, number, number]
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue
  }
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

describe("design languages (PAN-7134)", () => {
  it("lists eight dashboard themes, with Broadsheet as the default", () => {
    expect(DESIGN_LANGUAGE_IDS).toEqual(["broadsheet", "ledger", "blueprint", "graphite", "iris", "kelp", "kiln", "rosewood"])
    expect(DEFAULT_DESIGN_LANGUAGE).toBe("broadsheet")
    expect(DESIGN_LANGUAGE_IDS.map((id) => DESIGN_LANGUAGES[id].name)).toEqual(["Broadsheet", "Ledger", "Blueprint", "Graphite", "Iris", "Kelp", "Kiln", "Rosewood"])
  })

  it("accepts only listed ids", () => {
    expect(DESIGN_LANGUAGE_IDS.every(isDesignLanguage)).toBe(true)
    for (const value of ["toString", "xbrief", "Blueprint", "", undefined, null, 1]) expect(isDesignLanguage(value)).toBe(false)
  })

  it("names every id in the rule that error messages use", () => {
    expect(DESIGN_LANGUAGE_RULE).toBe(`must be one of ${DESIGN_LANGUAGE_IDS.join(", ")}`)
  })

  it("gives Blueprint its own terminal palette only with a built-in color theme", () => {
    const { "overdeck-light": light, "overdeck-dark": dark } = BUILTIN_COLOR_THEMES
    expect(designTerminalPalette(light, "blueprint")?.background).toBe("#f3f7fa")
    expect(designTerminalPalette(dark, "blueprint")?.background).toBe("#0f1d28")
    expect(designTerminalPalette({ builtin: false, type: "dark" }, "blueprint")).toBeUndefined()
    for (const id of ["broadsheet", "ledger"] as const) expect(designTerminalPalette(dark, id)).toBeUndefined()
  })

  const themed = DESIGN_LANGUAGE_IDS.filter((id) => id !== "broadsheet" && id !== "ledger")
  describe.each(themed)("%s terminal", (id) => {
    it.each(["light", "dark"] as const)("keeps custom colors and reaches 4.5:1 in %s", (type) => {
      expect(designTerminalPalette({ builtin: false, type }, id)).toBeUndefined()
      const palette = designTerminalPalette({ builtin: true, type }, id)
      expect(palette).toBeDefined()
      const { background, cursorAccent, selectionBackground, ...colors } = palette!
      // Dark black is the background itself, as in the built-in palettes.
      const low = Object.entries(colors).filter(([key, value]) => !(type === "dark" && key === "black") && contrast(value, background) < 4.5)
      expect(low).toEqual([])
      expect(contrast(colors.foreground, selectionBackground)).toBeGreaterThanOrEqual(4.5)
      expect(cursorAccent).toBe(background)
    })
  })
})
