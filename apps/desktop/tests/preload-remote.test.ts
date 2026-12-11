import { afterEach, describe, expect, it, vi } from "vitest";

// PAN-6050 review: a remote machine's dashboard window gets no native-tab `browser` bridge,
// so it never offers Render natively or draws an empty native slot.

const exposed = vi.hoisted(() => ({ bridge: null as Record<string, unknown> | null }));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (_name: string, value: Record<string, unknown>) => void (exposed.bridge = value) },
  ipcRenderer: { on: vi.fn(), removeListener: vi.fn(), send: vi.fn(), sendSync: vi.fn(() => ""), invoke: vi.fn(async () => undefined) },
}));

const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  exposed.bridge = null;
  vi.resetModules();
});

async function loadPreload(argv: string[]) {
  process.argv = [...originalArgv, ...argv];
  await import("../src/preload");
  return exposed.bridge!;
}

describe("preload bridge by mode", () => {
  it("exposes the native browser bridge in a local dashboard window", async () => {
    const bridge = await loadPreload([]);
    expect(bridge["browser"]).toBeDefined();
    expect((bridge["previewTunnel"] as { available: boolean }).available).toBe(false);
  });

  it("omits it in a remote machine's dashboard window, which offers the preview tunnel instead", async () => {
    const bridge = await loadPreload(["--overdeck-remote-dashboard"]);
    expect(bridge["browser"]).toBeUndefined();
    expect((bridge["previewTunnel"] as { available: boolean }).available).toBe(true);
  });
});
