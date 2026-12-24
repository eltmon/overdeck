import { describe, expect, it } from "vitest"
import { DEFAULT_DESIGN_LANGUAGE, DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGE_RULE, DESIGN_LANGUAGES, isDesignLanguage } from "../design-language"

describe("design languages (PAN-7134)", () => {
  it("lists Broadsheet, Ledger and Blueprint, with Broadsheet as the default", () => {
    expect(DESIGN_LANGUAGE_IDS).toEqual(["broadsheet", "ledger", "blueprint"])
    expect(DEFAULT_DESIGN_LANGUAGE).toBe("broadsheet")
    expect(DESIGN_LANGUAGE_IDS.map((id) => DESIGN_LANGUAGES[id].name)).toEqual(["Broadsheet", "Ledger", "Blueprint"])
  })

  it("accepts only listed ids", () => {
    expect(DESIGN_LANGUAGE_IDS.every(isDesignLanguage)).toBe(true)
    for (const value of ["toString", "xbrief", "Blueprint", "", undefined, null, 1]) expect(isDesignLanguage(value)).toBe(false)
  })

  it("names every id in the rule that error messages use", () => {
    expect(DESIGN_LANGUAGE_RULE).toBe("must be one of broadsheet, ledger, blueprint")
  })
})
