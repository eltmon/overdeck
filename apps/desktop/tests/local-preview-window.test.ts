import { describe, expect, it, vi } from "vitest";

import { openLocalPreview, refusalHtml, stripAction, TUNNEL_OFF_MESSAGE } from "../src/browser/local-preview-window";
import { TunnelRefusedError } from "../src/browser/loopback-tunnel";

// PAN-6050 WI-18 (D-13): the local preview window.

function fakeViews() {
  const contents = () => {
    const listeners = new Map<string, (event: unknown, url: string) => void>();
    return {
      loadURL: vi.fn(async () => undefined),
      getURL: vi.fn(() => "http://localhost:5173/now"),
      on: vi.fn((name: string, listener: (event: unknown, url: string) => void) => listeners.set(name, listener)),
      executeJavaScript: vi.fn(async () => undefined),
      navigationHistory: { goBack: vi.fn(), goForward: vi.fn() },
      reload: vi.fn(),
      fire: (name: string, url: string) => listeners.get(name)?.({}, url),
    };
  };
  return { strip: contents(), guest: contents(), close: vi.fn(), focus: vi.fn() };
}

describe("local preview window", () => {
  it("shows the tunnel-off sentence when the door answers 403 tunnel_disabled (ac3)", async () => {
    const views = fakeViews();
    await openLocalPreview(
      { tabId: "t1", url: "http://localhost:5173/" },
      { createViews: () => views as never, probe: async () => { throw new TunnelRefusedError("tunnel_disabled", "Preview tunnel is off."); }, openInOverdeck: vi.fn() },
    );
    expect(TUNNEL_OFF_MESSAGE).toBe("The remote machine has the preview tunnel turned off.");
    expect(views.guest.loadURL).toHaveBeenCalledWith(refusalHtml(TUNNEL_OFF_MESSAGE));
    expect(decodeURIComponent(String(views.guest.loadURL.mock.calls[0]![0]))).toContain(TUNNEL_OFF_MESSAGE);
  });

  it("loads the page and drives it from the strip", async () => {
    const views = fakeViews();
    const openInOverdeck = vi.fn();
    await openLocalPreview({ tabId: "t1", url: "http://localhost:5173/" }, { createViews: () => views as never, probe: async () => undefined, openInOverdeck });
    expect(views.guest.loadURL).toHaveBeenCalledWith("http://localhost:5173/");
    views.strip.fire("did-navigate-in-page", "data:text/html,x#0:back");
    expect(views.guest.navigationHistory.goBack).toHaveBeenCalled();
    views.strip.fire("did-navigate-in-page", "data:text/html,x#1:go:localhost%3A3000%2Fdocs");
    expect(views.guest.loadURL).toHaveBeenLastCalledWith("http://localhost:3000/docs");
    views.guest.fire("did-navigate", "http://localhost:3000/docs");
    expect(views.strip.executeJavaScript).toHaveBeenCalledWith('setAddress("http://localhost:3000/docs")');
    views.strip.fire("did-navigate-in-page", "data:text/html,x#2:overdeck");
    expect(openInOverdeck).toHaveBeenCalledWith("t1", "http://localhost:5173/now");
    expect(views.close).toHaveBeenCalled();
  });

  it("reads strip actions", () => {
    expect(stripAction("data:x#3:reload")).toEqual({ kind: "reload" });
    expect(stripAction("data:x#4:go:https%3A%2F%2Flocalhost%3A8443")).toEqual({ kind: "go", url: "https://localhost:8443" });
    expect(stripAction("data:x")).toBeNull();
  });
});
