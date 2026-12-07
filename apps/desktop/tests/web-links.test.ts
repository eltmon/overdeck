import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { createWebLinkInbox, installWebLinks, WEB_LINK_IPC, webLinkFromOpenFile, webLinkFromOpenUrl } from "../src/browser/web-links";

// PAN-6050 WI-21 (D-17): links macOS hands Overdeck as the default browser.

const fakeApp = () => {
  const listeners = new Map<string, (event: { preventDefault(): void }, value: string) => void>();
  const app = { on: (name: string, listener: (event: { preventDefault(): void }, value: string) => void) => listeners.set(name, listener) };
  const fire = (name: string, value: string) => {
    const preventDefault = vi.fn();
    listeners.get(name)!({ preventDefault }, value);
    return preventDefault;
  };
  return { app, fire };
};

const target = () => {
  const send = vi.fn();
  return { send, isDestroyed: () => false };
};

describe("web links (D-17)", () => {
  it("delivers an open-url that came before the window exactly once when the window loads (ac2)", () => {
    const { app, fire } = fakeApp();
    const inbox = createWebLinkInbox({ reveal: vi.fn() });
    installWebLinks(app as never, inbox);
    expect(fire("open-url", "https://example.com/a")).toHaveBeenCalled();
    const window = target();
    inbox.ready(window);
    expect(window.send).toHaveBeenCalledTimes(1);
    expect(window.send).toHaveBeenCalledWith(WEB_LINK_IPC.OPEN, { url: "https://example.com/a" });
    inbox.ready(window);
    expect(window.send).toHaveBeenCalledTimes(1);
    fire("open-url", "http://localhost:5173/");
    expect(window.send).toHaveBeenLastCalledWith(WEB_LINK_IPC.OPEN, { url: "http://localhost:5173/" });
  });

  it("ignores an open-url that is not http(s) (ac3)", () => {
    const { app, fire } = fakeApp();
    const reveal = vi.fn();
    const inbox = createWebLinkInbox({ reveal });
    installWebLinks(app as never, inbox);
    const window = target();
    inbox.ready(window);
    fire("open-url", "mailto:someone@example.com");
    expect(window.send).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(webLinkFromOpenUrl("not a url")).toBeNull();
  });

  it("turns an open-file of an HTML document into a file:// link (ac4)", () => {
    const { app, fire } = fakeApp();
    const inbox = createWebLinkInbox({ reveal: vi.fn() });
    installWebLinks(app as never, inbox);
    const window = target();
    inbox.ready(window);
    expect(fire("open-file", "/tmp/x.html")).toHaveBeenCalled();
    // pathToFileURL is platform-specific: Windows resolves `/tmp` against the current drive.
    expect(window.send).toHaveBeenCalledWith(WEB_LINK_IPC.OPEN, { url: pathToFileURL("/tmp/x.html").href });
    expect(fire("open-file", "/tmp/notes.txt")).not.toHaveBeenCalled();
    expect(webLinkFromOpenFile("/tmp/page.XHTML")).toBe(pathToFileURL("/tmp/page.XHTML").href);
  });

  it("waits again when the window is gone", () => {
    const inbox = createWebLinkInbox({ reveal: vi.fn() });
    const gone = { send: vi.fn(), isDestroyed: () => true };
    inbox.ready(gone);
    inbox.openUrl("https://example.com/b");
    expect(gone.send).not.toHaveBeenCalled();
    const next = target();
    inbox.ready(next);
    expect(next.send).toHaveBeenCalledWith(WEB_LINK_IPC.OPEN, { url: "https://example.com/b" });
  });
});
