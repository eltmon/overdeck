// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserContexts.test.ts @ c60c07ab2a1
//
// PAN-6037: the desktop upload test (connectDesktopPage) is dropped with that method; the
// real-browser identity test moved to server-browser-contexts.slow.test.ts.
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";

import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getOverdeckHome } from "../../paths.js";
import { browserProfilesDir } from "../host-lock.js";
import { environmentHash } from "../partitions.js";
import {
  CONTEXT_CLOSING_HOOK_MS,
  INCOGNITO_BROWSER_PROFILE_ID,
  LINKED_PROXY_UNAVAILABLE_MESSAGE,
  presentIdentity,
  ServerBrowserContexts,
} from "../server-browser-contexts.js";

const launches = vi.hoisted(() => ({
  dropPushSubscriptions: vi.fn<(directory: string) => Promise<void>>().mockResolvedValue(undefined),
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));
vi.spyOn(chromium, "launch").mockImplementation(launches.launch);
vi.spyOn(chromium, "launchPersistentContext").mockImplementation(launches.persistent);
vi.mock("node:fs/promises", () => ({ mkdir: launches.mkdir, chmod: launches.chmod, rm: launches.rm, readdir: launches.readdir }));
vi.mock("../network/profile-preferences.js", () => ({ dropPushSubscriptions: launches.dropPushSubscriptions }));

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => []),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
  launches.dropPushSubscriptions.mockReset().mockResolvedValue(undefined);
});

describe("ServerBrowserContexts", () => {
  // Overdeck (PAN-6042 D-8): the navigation-policy PAC per browser process.
  it("launches the agents profile with the private rule and default without it", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const policyArgs = vi.fn(async ({ privateNetwork }: { readonly privateNetwork: boolean }) => [
      `--proxy-pac-url=data:private-${privateNetwork}`,
      "--proxy-bypass-list=<-loopback>",
    ]);
    const pool = new ServerBrowserContexts({ ...options(), policyArgs });
    await pool.contextFor("agents");
    await pool.contextFor("default");
    const args = launches.persistent.mock.calls.map(([, launchOptions]) => launchOptions?.args ?? []);
    expect(args[0]).toContain("--proxy-pac-url=data:private-true");
    expect(args[1]).toContain("--proxy-pac-url=data:private-false");
    expect(args[1]).toContain("--proxy-bypass-list=<-loopback>");
    await pool.close();
  });

  it("installs the request blocks on each context it opens, and refuses the context when they fail (PAN-6042)", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const contextBlocks = vi.fn(async (_context: BrowserContext, profileId: string) => {
      if (profileId === "broken") throw new Error("no policy");
    });
    const pool = new ServerBrowserContexts({ ...options(), contextBlocks });
    const context = await pool.contextFor("agents");
    expect(contextBlocks).toHaveBeenCalledWith(context, "agents");
    await expect(pool.contextFor("broken")).rejects.toThrow("no policy");
    await pool.close();
  });

  it("refuses to launch when the address blocks cannot be built", async () => {
    const policyArgs = vi.fn(async () => {
      throw new Error("no origins");
    });
    const pool = new ServerBrowserContexts({ ...options(), policyArgs });
    await expect(pool.contextFor("default")).rejects.toThrow(
      "Overdeck could not build its browser address blocks: no origins",
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    await pool.close();
  });

  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes scratch page context options to the shared context (PAN-6049 reader page)", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    try {
      await pool.scratchPage({ javaScriptEnabled: false });
      expect(browser.newContext).toHaveBeenCalledWith({ javaScriptEnabled: false });
    } finally {
      await pool.close();
    }
  });

  it("closes a scratch context when creating its page fails", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    const peer = await pool.contextFor("default", "peer");
    const context = await browser.newContext();
    const failure = new Error("newPage failed");
    browser.created[1]!.newPage.mockRejectedValueOnce(failure);
    browser.newContext.mockResolvedValueOnce(context);
    try {
      await expect(pool.scratchPage()).rejects.toBe(failure);
      expect(context.close).toHaveBeenCalledOnce();
      expect(browser.contexts()).toEqual([peer]);
      expect(peer.close).not.toHaveBeenCalled();
      expect(browser.close).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  });

  // PAN-8201 D-1: no web push, and only one blink-features switch.
  it("launches every browser without the Push API and without naming Safe Browsing", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    launches.launch.mockImplementation(async () => makeBrowser() as unknown as Browser);
    const pool = new ServerBrowserContexts({ ...options(), linkedProxy: async () => 1080, prepareLinkedPartition: async () => {} });
    await pool.contextFor("default");
    await pool.contextFor("agents");
    await pool.contextFor("default", undefined, { kind: "linked", environmentId: "env-fly" });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    const launched = [...launches.persistent.mock.calls.map(([, launch]) => launch), ...launches.launch.mock.calls.map(([launch]) => launch)];
    expect(launched).toHaveLength(4);
    for (const launch of launched) {
      const args = launch?.args ?? [];
      expect(args.filter((arg) => arg.startsWith("--disable-blink-features="))).toEqual([
        "--disable-blink-features=AutomationControlled,PushMessaging",
      ]);
      expect(args.filter((arg) => /safe.?browsing/i.test(arg))).toEqual([]);
    }
    await pool.close();
  });

  // PAN-8201 D-2: stored subscriptions go before Chromium starts.
  it("removes stored push subscriptions before a local or linked partition launches, and opens it when that fails", async () => {
    const order: string[] = [];
    launches.dropPushSubscriptions.mockImplementation(async (directory) => {
      order.push(`drop ${directory}`);
      throw new Error("EACCES");
    });
    launches.persistent.mockImplementation(async (directory) => {
      order.push(`launch ${directory}`);
      return makeContext() as unknown as BrowserContext;
    });
    const pool = new ServerBrowserContexts({ ...options(), linkedProxy: async () => 1080, prepareLinkedPartition: async () => {} });
    await pool.contextFor("default");
    await pool.contextFor("default", undefined, { kind: "linked", environmentId: "env-fly" });
    const linked = `/test/profiles/default@${environmentHash("env-fly")}`;
    expect(order).toEqual([
      "drop /test/profiles/default",
      "launch /test/profiles/default",
      `drop ${linked}`,
      `launch ${linked}`,
    ]);
    await pool.close();
  });

  // PAN-6048 D-2, D-5: extension launch flags only for eligible persistent partitions.
  it("launches eligible partitions extension-capable and Incognito, Agents and the shared browser without it", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    launches.launch.mockImplementation(async () => makeBrowser() as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await pool.contextFor("default");
    await pool.contextFor("p-0a1b2c3d");
    await pool.contextFor("agents");
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await pool.contextFor("default", "isolated-agent");
    const persistent = launches.persistent.mock.calls.map(([, launchOptions]) => launchOptions ?? {});
    for (const eligible of [persistent[0], persistent[1]]) {
      expect(eligible?.args).toContain("--enable-unsafe-extension-debugging");
      expect(eligible?.ignoreDefaultArgs).toEqual(["--enable-automation", "--disable-extensions"]);
    }
    expect(persistent[2]?.args).not.toContain("--enable-unsafe-extension-debugging");
    expect(persistent[2]?.ignoreDefaultArgs).toEqual(["--enable-automation"]);
    expect(launches.launch).toHaveBeenCalledTimes(1);
    const shared = launches.launch.mock.calls[0]?.[0] ?? {};
    expect(shared.args).not.toContain("--enable-unsafe-extension-debugging");
    expect(shared.ignoreDefaultArgs).toEqual(["--enable-automation"]);
    await pool.close();
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    // PAN-6037 (security review): profiles hold cookies, so only the owner may read them.
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true, mode: 0o700 });
    expect(launches.chmod).toHaveBeenCalledWith("/test/profiles/work%2Fteam", 0o700);
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("diagnoses a launcher failure against the real executable", async () => {
    const diagnosed = new Error("diagnosed");
    const diagnose = vi.fn(async () => diagnosed);
    const pool = new ServerBrowserContexts({
      ...options(),
      diagnose,
      launcher: vi.fn(async () => {
        throw new Error("EACCES");
      }),
    });
    await expect(pool.contextFor("default", "agent")).rejects.toBe(diagnosed);
    expect(diagnose).toHaveBeenCalledExactlyOnceWith("/test/chromium", expect.any(Error));
    expect(launches.launch).not.toHaveBeenCalled();
  });

  // PAN-8201: a failed launch leaves its output in the engine log, and diagnose still reads all of it.
  it("gives a failed launch to the engine log before diagnosing the same cause", async () => {
    const cause = new Error("launch failed\nBrowser logs:\nsandboxing failed");
    launches.persistent.mockRejectedValue(cause);
    const order: unknown[] = [];
    const engineLog = {
      attach: vi.fn(() => true),
      launchFailed: vi.fn((failure: unknown, name: string) => void order.push(["log", failure, name])),
    };
    const diagnose = vi.fn(async (_executable: string, failure: unknown) => {
      order.push(["diagnose", failure]);
      return undefined;
    });
    const pool = new ServerBrowserContexts({ ...options(), engineLog, diagnose });
    await expect(pool.contextFor("p-1")).rejects.toBe(cause);
    expect(order).toEqual([["log", cause, "p-1"], ["diagnose", cause]]);
    expect(engineLog.attach).not.toHaveBeenCalled();
    await pool.close();
  });

  it("attaches each process to the engine log under its profile, or as shared", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const engineLog = { attach: vi.fn(() => false), launchFailed: vi.fn() };
    const pool = new ServerBrowserContexts({ ...options(), engineLog });
    await expect(pool.contextFor("default")).resolves.toBe(human);
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(engineLog.attach.mock.calls).toEqual([[human, "default"], [browser, "shared"]]);
    await pool.close();
  });

  it("creates no launcher for a profile whose storage cannot be created", async () => {
    launches.mkdir.mockRejectedValueOnce(new Error("EACCES"));
    const { configuration } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    await expect(pool.contextFor("work/team")).rejects.toThrow("EACCES");
    expect(configuration.launcher).not.toHaveBeenCalled();
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("waits for the context to close when the same profile is cleared concurrently", async () => {
    const human = makeContext();
    const closed = Promise.withResolvers<void>();
    human.close.mockImplementation(async () => closed.promise);
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());
    await pool.contextFor("work/team");

    const first = pool.clearProfile("work/team");
    const second = pool.clearProfile("work/team");
    const deletionsBeforeClose = launches.rm.mock.calls.length;
    closed.resolve();
    await Promise.all([first, second]);

    expect(deletionsBeforeClose).toBe(0);
    expect(human.close).toHaveBeenCalledTimes(1);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("opens a profile requested during its clear only after the storage is deleted", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work/team");
    const removing = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    let deleted = false;
    launches.rm.mockImplementationOnce(async () => {
      removing.resolve();
      await removed.promise;
      deleted = true;
    });
    const launchedAfterDelete: Array<boolean> = [];
    configuration.executable.mockImplementation(async () => {
      launchedAfterDelete.push(deleted);
      return "/test/chromium";
    });
    const clearing = pool.clearProfile("work/team");
    const reopening = pool.contextFor("work/team");
    await removing.promise;
    removed.resolve();
    await Promise.all([clearing, reopening]);
    expect(launchedAfterDelete).toEqual([true]);
    await pool.close();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("allows only an explicit sandbox opt-out", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts({
      ...options(),
      sandbox: false,
    });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(launches.launch).toHaveBeenCalledWith(
      expect.objectContaining({ chromiumSandbox: false }),
    );
    await pool.close();
  });

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it("cleans up a browser whose launch finishes during shutdown and rejects future work", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    launches.launch.mockReturnValue(launch.promise);
    const pool = new ServerBrowserContexts(options());
    const opening = expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    const closing = pool.close();
    launch.resolve(browser as unknown as Browser);
    await Promise.all([opening, closing]);
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("closed");
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.created[0]?.close).toHaveBeenCalled();
  });

  // PAN-6037
  it("launches Playwright's Chromium in new headless mode with the sandbox from browser.sandbox", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const sandboxed = new ServerBrowserContexts(options());
    await sandboxed.contextFor("default");
    expect(launches.persistent.mock.calls[0]?.[1]).toMatchObject({
      channel: "chromium",
      headless: true,
      chromiumSandbox: true,
    });
    await sandboxed.close();
    const unsandboxed = new ServerBrowserContexts({ ...options(), sandbox: false });
    await unsandboxed.contextFor("default");
    expect(launches.persistent.mock.calls[1]?.[1]).toMatchObject({ channel: "chromium", chromiumSandbox: false });
    await unsandboxed.close();
  });

  // PAN-6037
  it("opens the default profile once, under ~/.overdeck/browser/profiles/default", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), profilesDir: browserProfilesDir() });
    const [first, second] = await Promise.all([pool.contextFor("default"), pool.contextFor("default")]);
    expect(first).toBe(second);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      NodePath.join(getOverdeckHome(), "browser", "profiles", "default"),
      expect.any(Object),
    );
    await pool.close();
  });

  // PAN-6044
  it("closeContext closes and forgets one partition without deleting files", async () => {
    const contexts = [makeContext(), makeContext()];
    launches.persistent
      .mockResolvedValueOnce(contexts[0] as unknown as BrowserContext)
      .mockResolvedValueOnce(contexts[1] as unknown as BrowserContext);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const first = await pool.contextFor("p-1");
    expect(await pool.closeContext("p-1")).toBe(true);
    expect(contexts[0]!.close).toHaveBeenCalledOnce();
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(first);
    expect(launches.rm).not.toHaveBeenCalled();
    const second = await pool.contextFor("p-1");
    expect(second).not.toBe(first);
    expect(launches.persistent).toHaveBeenCalledTimes(2);
    expect(await pool.closeContext("p-unknown")).toBe(false);
    await pool.close();
  });

  // PAN-6044
  it("onContextOpen fires exactly once per created context, before contextFor resolves", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const opened: Array<[unknown, string]> = [];
    const pool = new ServerBrowserContexts({
      ...options(),
      onContextOpen: async (context, profileId) => {
        opened.push([context, profileId]);
      },
    });
    const [a, again] = await Promise.all([pool.contextFor("p-1"), pool.contextFor("p-1")]);
    expect(a).toBe(again);
    const incognito = await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(opened).toEqual([
      [a, "p-1"],
      [incognito, INCOGNITO_BROWSER_PROFILE_ID],
    ]);
    await pool.closeContext("p-1");
    const reopened = await pool.contextFor("p-1");
    expect(opened).toHaveLength(3);
    expect(opened[2]).toEqual([reopened, "p-1"]);
    await pool.close();
  });

  // PAN-6045
  it("runs onContextClosing before closing a partition, never for an isolated context, and passes the isolation key", async () => {
    const order: string[] = [];
    launches.persistent.mockImplementation(async () => {
      const context = makeContext();
      context.close.mockImplementation(async () => void order.push("close"));
      return context as unknown as BrowserContext;
    });
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const keys: Array<string | undefined> = [];
    const closing: string[] = [];
    const pool = new ServerBrowserContexts({
      ...options(),
      onContextOpen: (_context, _profileId, isolationKey) => void keys.push(isolationKey),
      onContextClosing: async (_context, profileId) => {
        await Promise.resolve();
        closing.push(profileId);
        order.push(`closing ${profileId}`);
      },
    });
    await pool.contextFor("p-1");
    await pool.contextFor("p-2", "agent-session-1");
    expect(keys).toEqual([undefined, "agent-session-1"]);
    await pool.closeContext("p-1");
    expect(order).toEqual(["closing p-1", "close"]);
    await pool.contextFor("p-3");
    await pool.close();
    expect(closing).toEqual(["p-1", "p-3"]);
  });

  // PAN-6045
  it("does not wait more than 5 s for a hung closing hook", async () => {
    vi.useFakeTimers();
    try {
      const context = makeContext();
      launches.persistent.mockResolvedValueOnce(context as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), onContextClosing: () => new Promise<void>(() => undefined) });
      await pool.contextFor("p-1");
      const closed = pool.closeContext("p-1");
      await vi.advanceTimersByTimeAsync(CONTEXT_CLOSING_HOOK_MS);
      expect(await closed).toBe(true);
      expect(context.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // PAN-6044
  it("keeps a context usable when onContextOpen throws", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({
      ...options(),
      onContextOpen: () => {
        throw new Error("grants failed");
      },
    });
    await expect(pool.contextFor("p-1")).resolves.toBeDefined();
    await pool.close();
  });

  // PAN-6044: presentAsChrome became presentIdentity; the mode decides the Google Chrome brand.
  it("presentIdentity sends the identity the mode names", async () => {
    const sent: Array<{ method: string; params?: unknown }> = [];
    const cdp = {
      send: async (method: string, params?: unknown) => {
        sent.push({ method, params });
        return method === "Browser.getVersion"
          ? { product: "HeadlessChrome/153.0.8010.12", userAgent: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/153.0.0.0 Safari/537.36" }
          : {};
      },
    };
    const brandsSent = async (mode: "standard" | "chrome") => {
      sent.length = 0;
      await presentIdentity(cdp as never, { platform: "linux", arch: "x64" }, mode);
      const override = sent.find((call) => call.method === "Emulation.setUserAgentOverride")!.params as {
        userAgent: string;
        userAgentMetadata: { brands: Array<{ brand: string }> };
      };
      expect(override.userAgent).toBe("Mozilla/5.0 (X11; Linux x86_64) Chrome/153.0.0.0 Safari/537.36");
      return override.userAgentMetadata.brands.map((entry) => entry.brand);
    };
    expect(await brandsSent("standard")).toEqual(["Chromium", "Not A(Brand"]);
    expect(await brandsSent("chrome")).toEqual(["Chromium", "Google Chrome", "Not A(Brand"]);
  });

  // PAN-6044 review: a contextFor during closeContext waits for the old Chromium to exit.
  it("serializes a contextFor of the same partition behind closeContext", async () => {
    const first = makeContext();
    const closed = Promise.withResolvers<void>();
    first.close.mockImplementation(async () => {
      await closed.promise;
    });
    launches.persistent
      .mockResolvedValueOnce(first as unknown as BrowserContext)
      .mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());
    await pool.contextFor("p-1");
    const closing = pool.closeContext("p-1");
    const reopening = pool.contextFor("p-1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(launches.persistent).toHaveBeenCalledTimes(1);
    closed.resolve();
    expect(await closing).toBe(true);
    await reopening;
    expect(launches.persistent).toHaveBeenCalledTimes(2);
    await pool.close();
  });
});

// PAN-6047 (WI-9b, D-2, D-3, D-4): linked partitions.
describe("ServerBrowserContexts linked partitions (PAN-6047)", () => {
  const LINKED = { kind: "linked", environmentId: "env-fly" } as const;
  const linkedDir = `/test/profiles/default@${environmentHash("env-fly")}`;

  it("launches a linked partition through the SOCKS proxy without the PAC, after preparing its directory", async () => {
    launches.persistent.mockImplementation(async () => makeContext() as unknown as BrowserContext);
    const policyArgs = vi.fn(async () => ["--proxy-pac-url=data:pac", "--proxy-bypass-list=<-loopback>"]);
    const linkedProxy = vi.fn(async () => 41_080);
    const prepareLinkedPartition = vi.fn(async () => {});
    const onContextOpen = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), policyArgs, linkedProxy, prepareLinkedPartition, onContextOpen });
    const local = await pool.contextFor("default");
    const linked = await pool.contextFor("default", undefined, LINKED);
    expect(linked).not.toBe(local);
    const [, linkedCall] = launches.persistent.mock.calls;
    expect(linkedCall?.[0]).toBe(linkedDir);
    const args = linkedCall?.[1]?.args ?? [];
    expect(args).toContain("--proxy-server=socks5://127.0.0.1:41080");
    expect(args).toContain("--proxy-bypass-list=<-loopback>");
    expect(args.some((arg) => arg.startsWith("--proxy-pac-url"))).toBe(false);
    expect(linkedProxy).toHaveBeenCalledWith("env-fly", "default");
    expect(prepareLinkedPartition).toHaveBeenCalledWith(linkedDir);
    // The session-cookie hook is for local partitions only.
    expect(onContextOpen).toHaveBeenCalledTimes(1);
    await pool.contextFor("agents", undefined, LINKED);
    expect(linkedProxy).toHaveBeenLastCalledWith("env-fly", "agents");
    await pool.close();
  });

  it("refuses incognito and isolated contexts on a linked host, and a linked launch without a proxy", async () => {
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID, undefined, LINKED)).rejects.toThrow(
      "Incognito tabs browse from this machine only.",
    );
    await expect(pool.contextFor("default", "agent-1", LINKED)).rejects.toThrow("browse from this machine only");
    await expect(pool.contextFor("default", undefined, LINKED)).rejects.toThrow(LINKED_PROXY_UNAVAILABLE_MESSAGE);
    expect(launches.persistent).not.toHaveBeenCalled();
    await pool.close();
  });

  it("clears every partition directory of a profile, closing its linked context too", async () => {
    const linkedContext = makeContext();
    launches.persistent.mockImplementation(async () => linkedContext as unknown as BrowserContext);
    launches.readdir.mockResolvedValueOnce(["default", `default@${environmentHash("env-fly")}`, "other", "default@zz"]);
    const pool = new ServerBrowserContexts({ ...options(), linkedProxy: async () => 1080, prepareLinkedPartition: async () => {} });
    await pool.contextFor("default", undefined, LINKED);
    await pool.clearProfile("default");
    expect(linkedContext.close).toHaveBeenCalled();
    expect(launches.rm.mock.calls.map(([path]) => path)).toEqual(["/test/profiles/default", linkedDir]);
    await pool.close();
  });

  it("releases a linked partition's SOCKS reference when its context closes or its launch fails", async () => {
    const context = makeContext();
    launches.persistent.mockImplementationOnce(async () => context as unknown as BrowserContext);
    launches.persistent.mockImplementationOnce(async () => {
      throw new Error("launch failed");
    });
    const releaseLinkedProxy = vi.fn();
    const pool = new ServerBrowserContexts({
      ...options(),
      linkedProxy: async () => 1080,
      releaseLinkedProxy,
      prepareLinkedPartition: async () => {},
    });
    await pool.contextFor("default", undefined, LINKED);
    expect(releaseLinkedProxy).not.toHaveBeenCalled();
    await pool.closeContext("default", LINKED);
    expect(releaseLinkedProxy).toHaveBeenCalledExactlyOnceWith("env-fly", "default");
    await expect(pool.contextFor("agents", undefined, LINKED)).rejects.toThrow("launch failed");
    expect(releaseLinkedProxy).toHaveBeenLastCalledWith("env-fly", "agents");
    expect(releaseLinkedProxy).toHaveBeenCalledTimes(2);
    await pool.close();
  });
});
