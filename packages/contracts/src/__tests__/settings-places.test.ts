import { describe, expect, it } from "vitest"
import {
  findSettingsPaths,
  SETTINGS_PLACES,
  settingsPathText,
  settingsPlaceChain,
  settingsPlaceHref,
  type SettingsPlace,
} from "../settings-places"

/** The names a path links, as `[text, id]`. */
function linked(text: string, options?: Parameters<typeof findSettingsPaths>[1]) {
  return findSettingsPaths(text, options).map((match) => ({
    steps: match.steps.map((step) => [text.slice(step.start, step.end), step.id]),
    unknown: match.unknown,
  }))
}

const JIRA = [
  ["Settings", null],
  ["Tracker Keys", "tracker-keys"],
  ["Connect Jira", "tracker-keys-connect-jira"],
]

describe("findSettingsPaths (PAN-7826)", () => {
  it("reads all four arrows", () => {
    for (const arrow of ["→", "->", ">", "›"]) {
      expect(linked(`Open Settings ${arrow} Tracker Keys ${arrow} Connect Jira.`)).toEqual([{ steps: JIRA, unknown: null }])
      expect(linked(`Settings${arrow}Tracker Keys${arrow}Connect Jira`)).toEqual([{ steps: JIRA, unknown: null }])
    }
    expect(linked("Settings →\nTracker\nKeys\n→ Connect Jira")[0]?.steps.map(([, id]) => id)).toEqual([
      null, "tracker-keys", "tracker-keys-connect-jira",
    ])
    expect(linked("Settings\n\n→ Tracker Keys")).toEqual([])
  })

  it("gives each step its own range and id", () => {
    const text = "Go to “Settings” → “Tracker Keys” → \"connect jira\", then Settings → Browser → Network."
    expect(findSettingsPaths(text)).toEqual([
      {
        steps: [
          { start: 7, end: 15, id: null },
          { start: 20, end: 32, id: "tracker-keys" },
          { start: 37, end: 49, id: "tracker-keys-connect-jira" },
        ],
        unknown: null,
      },
      {
        steps: [
          { start: 57, end: 65, id: null },
          { start: 68, end: 75, id: "browser" },
          { start: 78, end: 85, id: "browser-network" },
        ],
        unknown: null,
      },
    ])
  })

  it("stops at an unknown name", () => {
    expect(linked("Settings → Tracker Keys → Foo bar → Baz (new)")).toEqual([
      { steps: JIRA.slice(0, 2), unknown: "Foo bar" },
    ])
    expect(linked("Settings → Tracker Keys → ")).toEqual([{ steps: JIRA.slice(0, 2), unknown: null }])
  })

  it("gives no steps when the first name is unknown", () => {
    expect(linked("Open Settings → Gogle, please")).toEqual([{ steps: [], unknown: "Gogle" }])
    expect(linked("Settings → Networking")).toEqual([{ steps: [], unknown: "Networking" }])
    expect(linked("Settings → Remote-control")).toEqual([{ steps: [], unknown: "Remote-control" }])
  })

  it("leaves paths of other products alone", () => {
    for (const text of [
      "System Settings → Privacy",
      "Android Settings → Apps",
      "GitHub > Settings > Developer settings",
      "GitHub's Settings → Network",
      "Your repo Settings → Security",
      "the settings → Network",
      "SettingsPage → Network",
      "Settings-page → Network",
      "Open Settings.",
    ]) {
      expect(findSettingsPaths(text), text).toEqual([])
    }
    expect(linked("Overdeck Settings → Network")[0]?.steps).toHaveLength(2)
    expect(linked("Dashboard Settings → Network")[0]?.steps).toHaveLength(2)
  })

  it("takes the longest name", () => {
    const places: readonly SettingsPlace[] = [
      { id: "a", label: "Merge" },
      { id: "b", label: "Merge Train" },
    ]
    expect(linked("Settings → Merge Train", { places })[0]?.steps[1]).toEqual(["Merge Train", "b"])
    expect(linked("Settings → Merge now", { places })[0]?.steps[1]).toEqual(["Merge", "a"])
    expect(linked("Settings → Desktop App → Auto-start", { formerly: true })[0]?.steps.map(([, id]) => id)).toEqual([
      null, "desktop", "desktop-auto-start",
    ])
  })

  it("accepts a former name only when asked", () => {
    expect(linked("Settings → Roles", { formerly: true })).toEqual([
      { steps: [["Settings", null], ["Roles", "model-routing"]], unknown: null },
    ])
    expect(linked("Settings → Roles")).toEqual([{ steps: [], unknown: "Roles" }])
  })

  it("reads GitHub under Tracker Keys as the key, and alone as the identities (PAN-8217)", () => {
    expect(linked("Settings → Tracker Keys → GitHub")[0]?.steps.at(-1)).toEqual(["GitHub", "tracker-keys-github"])
    expect(linked("Settings → GitHub")[0]?.steps.at(-1)).toEqual(["GitHub", "github-identities"])
  })

  // A pattern that backtracks would run into the test timeout here.
  it("reads a long run of spaces", () => {
    expect(findSettingsPaths(`Settings${" ".repeat(200_000)}x `.repeat(3))).toEqual([])
  })
})

describe("SETTINGS_PLACES (PAN-7826)", () => {
  it("ids are unique and every parent exists", () => {
    const places: readonly SettingsPlace[] = SETTINGS_PLACES
    const ids = places.map((place) => place.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const place of places) {
      expect(place.id).toMatch(/^[a-z0-9][a-z0-9-]*$/)
      if (place.parent) expect(ids, `parent of ${place.id}`).toContain(place.parent)
    }
  })

  it("Appearance is the first place", () => {
    expect(SETTINGS_PLACES[0].id).toBe("appearance")
    expect(settingsPathText("appearance")).toBe("Settings → Appearance")
    expect(settingsPlaceHref("appearance")).toBe("/settings#appearance")
  })

  it("every path is read back as its own place", () => {
    for (const { id } of SETTINGS_PLACES) {
      const [match] = findSettingsPaths(settingsPathText(id))
      expect(match?.unknown).toBeNull()
      expect(match?.steps.map((step) => step.id)).toEqual([null, ...settingsPlaceChain(id).map((place) => place.id)])
    }
  })

  it("gives the address of a place", () => {
    expect(settingsPlaceHref("tracker-keys-connect-jira")).toBe("/settings#tracker-keys-connect-jira")
    expect(settingsPlaceHref(null)).toBe("/settings")
  })
})
