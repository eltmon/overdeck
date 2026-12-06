import { describe, expect, it } from "vitest";

import { formatTrayDuration, formatTrayUsage, trayTitle, type TrayTightest } from "../src/tray-usage";

// PAN-6058 WI-22: the tray's plan-usage line and menu-bar title.

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

function tightest(over: Partial<TrayTightest> = {}): TrayTightest {
  return {
    providerName: "Codex",
    windowLabel: "5-hour",
    usedPercent: 91.6,
    resetsAt: new Date(NOW + 62 * 60_000).toISOString(),
    limitReached: false,
    ...over,
  };
}

describe("formatTrayUsage", () => {
  it.each([
    ["no reading", null, null],
    ["a full window", tightest(), "Codex 5-hour: 92% used · resets in 1h 2m"],
    ["a window under 80", tightest({ providerName: "Claude", windowLabel: "Weekly", usedPercent: 41.2, resetsAt: new Date(NOW + 3 * 86_400_000 + 4 * 3_600_000).toISOString() }), "Claude Weekly: 41% used · resets in 3d 4h"],
    ["a reached limit", tightest({ usedPercent: 40, limitReached: true, resetsAt: new Date(NOW + 5 * 60_000).toISOString() }), "Codex 5-hour: 100% used · resets in 5m"],
    ["no reset time", tightest({ resetsAt: null }), "Codex 5-hour: 92% used"],
  ])("formats %s", (_label, input, expected) => {
    expect(formatTrayUsage(input, NOW)).toBe(expected);
  });
});

describe("trayTitle", () => {
  it("shows the percent from 80 % or when a limit is reached, otherwise nothing", () => {
    expect(trayTitle(tightest())).toBe(" 92%");
    expect(trayTitle(tightest({ usedPercent: 40, limitReached: true }))).toBe(" 100%");
    expect(trayTitle(tightest({ usedPercent: 79 }))).toBe("");
    expect(trayTitle(tightest({ usedPercent: 79.6 }))).toBe(" 80%");
    expect(trayTitle(null)).toBe("");
  });
});

describe("formatTrayDuration", () => {
  it("rounds down to now, minutes, hours and days", () => {
    expect(formatTrayDuration(-5_000)).toBe("now");
    expect(formatTrayDuration(30_000)).toBe("now");
    expect(formatTrayDuration(5 * 60_000)).toBe("5m");
    expect(formatTrayDuration(62 * 60_000)).toBe("1h 2m");
    expect(formatTrayDuration((2 * 24 + 4) * 3_600_000)).toBe("2d 4h");
  });
});
