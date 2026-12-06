/**
 * PAN-5702: since Electron 42 a macOS notification fails for an unsigned app. The failure is
 * reported once, with its cause, instead of vanishing. Electron and main.ts are mocked.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => [] as Array<{ handlers: Map<string, (...args: unknown[]) => void> }>);

vi.mock("electron", () => {
  class FakeNotification {
    static isSupported() {
      return true;
    }
    handlers = new Map<string, (...args: unknown[]) => void>();
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }
    show() {
      shown.push(this);
    }
  }
  return { app: { on: vi.fn() }, ipcMain: { handle: vi.fn() }, Notification: FakeNotification };
});
vi.mock("../src/main.js", () => ({
  IPC: { NOTIFY: "pan:notify" },
  showOrCreateWindow: vi.fn(),
  resolveResourcePath: vi.fn(() => null),
}));
vi.mock("../src/settings.js", () => ({
  getDesktopSettings: () => ({ notifications: { inputNeeded: true, workComplete: true } }),
}));

const { sendNotification } = await import("../src/notifications.js");

beforeEach(() => {
  shown.length = 0;
});

describe("desktop notifications (PAN-5702)", () => {
  it("handles a failed notification and reports it once, with the cause", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    sendNotification("inputNeeded", "Needs you", "PAN-1");
    sendNotification("workComplete", "Done", "PAN-2");
    expect(shown).toHaveLength(2);
    for (const notification of shown) expect(notification.handlers.has("failed")).toBe(true);

    shown[0]!.handlers.get("failed")!({}, "UNNotification: not authorized");
    shown[1]!.handlers.get("failed")!({}, "UNNotification: not authorized");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("UNNotification: not authorized");
    warn.mockRestore();
  });
});
