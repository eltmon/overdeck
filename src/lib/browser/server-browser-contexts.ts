// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserContexts.ts @ c60c07ab2a1
// upstream: packages/contracts/src/browserProfile.ts @ c60c07ab2a1
//
// PAN-6037 adaptations: the sandbox comes from the
// `sandbox` option (browser.sandbox) instead of an environment variable; launch options add
// `channel: "chromium"` so Playwright's full Chromium runs in new headless mode (D-4, CP-1);
// `stubWorkerBadges` reports whether it found Playwright's in-process session, so a test can
// pin it to the installed playwright-core. PAN-6042 adds the navigation-policy PAC arguments
// per browser process (`policyArgs`; the private rule only for the agents profile). The `launcher` option stays in the type but
// Overdeck leaves it unset: Chromium runs in the dashboard's process tree.
//
// PAN-6044 adaptations: profile directories come from `partitionDirectory` (partitions.ts,
// ORCA-16) and the persistent cache is keyed by `partitionKey` for the local host; isolated
// shared contexts keep a separate key shape. `closeContext` closes one partition without
// deleting files, and `onContextOpen` runs once for each context this pool creates.
//
// PAN-6045 adaptations: `onContextOpen` also receives the isolation key, and `onContextClosing`
// runs (bounded) before a deliberate close of a local partition, for the session-cookie keeper.
// `presentAsChrome`/`chromeIdentity` became `presentIdentity`/`identityFor` (site-identity.ts):
// the identity mode chooses whether the Google Chrome brand is added; the launch
// `--user-agent` flag is unchanged.
//
// PAN-6047 adaptations (D-2, D-3, D-4): a persistent partition is keyed and stored by
// (profile, execution host). A linked partition launches with
// `--proxy-server=socks5://127.0.0.1:<port>` from `linkedProxy` and `--proxy-bypass-list=<-loopback>`
// instead of the navigation-policy PAC (the PAC wins over --proxy-server and never proxies
// loopback, §3), after its WebRTC preference is merged. Incognito and isolated contexts refuse a
// linked host. The session-cookie hooks run for local partitions only. `clearProfile` removes
// every partition directory of the profile.
// PAN-6049: scratchPage takes context options (the DevTools reader page sets javaScriptEnabled: false).
//
// PAN-6048 adaptations: an extension-eligible persistent partition (any profile but `incognito` and
// `agents`) launches with `--enable-unsafe-extension-debugging` and without Playwright's default
// `--disable-extensions`, so extensions load at runtime through `Extensions.loadUnpacked` (D-2). The
// shared browser (Incognito, isolated contexts, scratch pages) keeps today's options.
//
// PAN-8201 (D-1, D-2): no web push. The `PushMessaging` Blink feature is off on every launch, and a
// partition's stored subscriptions are removed before its Chromium starts, so the engine does not
// contact Google's push service by itself.
//
// PAN-6050 (P14 D-1): `connectDesktopPage` is ported as a module function, not a pool method, so a
// native desktop tab needs no installed engine.
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { AGENT_BROWSER_PROFILE_ID } from "@overdeck/contracts";

import type { EngineLog } from "./engine-log.js";
import { dropPushSubscriptions } from "./network/profile-preferences.js";
import { ensureWebRtcPreference } from "./network/webrtc-preference.js";
import {
  isPartitionOfProfile,
  LOCAL_EXECUTION_HOST,
  partitionDirectory,
  partitionKey,
  type ExecutionHost,
} from "./partitions.js";
import { sandboxDisabled } from "./preview-browser-host.js";
import { chromeToken, identityFor, type IdentityKind } from "./site-identity.js";

/** t3code contracts browserProfile.ts: the profile that never persists storage. */
export const INCOGNITO_BROWSER_PROFILE_ID = "incognito";

/** PAN-6048 D-5: extensions run in every local persistent profile but Incognito and Agents. */
export const isExtensionEligibleProfile = (profileId: string): boolean =>
  profileId !== INCOGNITO_BROWSER_PROFILE_ID && profileId !== AGENT_BROWSER_PROFILE_ID;

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

/**
 * Connects Playwright to one desktop tab's relay endpoint (PAN-6050 D-1). Only the desktop app
 * that spawned this server gets the channel, so `isLocal` lets uploads pass file paths.
 */
export async function connectDesktopPage(endpoint: string): Promise<{ readonly browser: Browser; readonly page: Page }> {
  const { chromium } = loadPlaywright();
  const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
  const page = browser.contexts().flatMap((context) => context.pages())[0];
  if (!page) {
    await browser.close().catch(constVoid);
    throw new Error("The desktop tab has no page.");
  }
  return { browser, page };
}

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

// The headless shell binds no BadgeService for service workers and kills the renderer of a
// worker that calls navigator.setAppBadge. Playwright resumes each worker itself, so the stub
// can only go in ahead of that resume through its in-process session; without it nothing is stubbed.
//
// PAN-7805: the same session is told not to take HTTP password challenges. Every context has a route
// (makeContextBlocks), for which Playwright intercepts with `handleAuthRequests`, and it answers
// "Default" to each challenge. Since Chromium 161 that answer ends the challenge: the page fails with
// ERR_INVALID_AUTH_CREDENTIALS and `document-fetch.ts` never hears of it. Overdeck sets no
// `httpCredentials`, so Playwright has nothing to answer itself.
export const stubWorkerBadges = (client: Browser | BrowserContext): boolean => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: {
      readonly toImpl?: (
        client: unknown,
      ) =>
        | { readonly _session?: CdpSession; readonly _browser?: { readonly _session?: CdpSession } }
        | undefined;
    };
  };
  const impl = connection?.toImpl?.(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return false;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      if (method === "Fetch.enable") return send(method, { ...params, handleAuthRequests: false });
      return send(method, params);
    };
    return session;
  };
  return true;
};

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (
    executable: string,
  ) => Promise<{ readonly path: string; readonly release: () => Promise<void> } | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  /** PAN-8201: takes each browser process's own output. */
  readonly engineLog?: EngineLog;
  readonly env?: NodeJS.ProcessEnv;
  /** `browser.sandbox`; only an explicit false disables Chromium's sandbox. */
  readonly sandbox?: boolean;
  /** Names Chrome in the browser's own user agent, which is all a service worker ever sends. */
  readonly chrome: { readonly version: string; readonly platform: NodeJS.Platform };
  /** Closes the shared browser once it has held no context for this long. */
  readonly idleBrowserMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
  /**
   * Overdeck (PAN-6042 D-8): navigation-policy launch arguments (the PAC) for one browser
   * process; `privateNetwork` is true for the agents profile. A failure refuses the launch.
   */
  readonly policyArgs?: (options: { readonly privateNetwork: boolean }) => Promise<readonly string[]>;
  /**
   * Overdeck (PAN-6042 CP-6A fallback 1): installs the request-level address blocks on each context
   * this pool opens, before any page loads. A failure closes the context and refuses it.
   */
  readonly contextBlocks?: (context: BrowserContext, profileId: string) => Promise<void>;
  /**
   * Runs once for each context this pool creates, before `contextFor` resolves (PAN-6044:
   * re-applies remembered site permissions). A failure is ignored: the context stays usable.
   */
  readonly onContextOpen?: (
    context: BrowserContext,
    profileId: string,
    /** PAN-6045: set for an isolated shared context, which the session-cookie keeper ignores. */
    isolationKey: string | undefined,
  ) => void | Promise<void>;
  /**
   * PAN-6045: runs before this pool closes a local partition on purpose (`closeContext`, `close`),
   * bounded to 5 s; the session-cookie keeper saves there. Never runs for isolated contexts.
   */
  readonly onContextClosing?: (context: BrowserContext, profileId: string) => Promise<void>;
  /**
   * PAN-6047 D-2, D-5: the local port of the SOCKS server that carries a linked environment's
   * traffic for a policy class. Unset: linked partitions refuse to launch.
   */
  readonly linkedProxy?: (environmentId: string, policyClass: "default" | "agents") => Promise<number>;
  /** PAN-6047: gives back one `linkedProxy` reference: its launch failed or its context closed. */
  readonly releaseLinkedProxy?: (environmentId: string, policyClass: "default" | "agents") => void;
  /** PAN-6047 D-3: prepares a linked partition directory before each launch (default: the WebRTC preference). */
  readonly prepareLinkedPartition?: (directory: string) => Promise<void>;
}

export const LINKED_PROXY_UNAVAILABLE_MESSAGE = "Browsing through a linked machine is not available in this process.";
export const INCOGNITO_LINKED_MESSAGE = "Incognito tabs browse from this machine only.";
export const ISOLATED_LINKED_MESSAGE = "Isolated browser contexts browse from this machine only.";

/** How long a closing hook may hold up a partition close. */
export const CONTEXT_CLOSING_HOOK_MS = 5_000;

const linkedPolicyClass = (profileId: string | undefined): "default" | "agents" =>
  profileId === AGENT_BROWSER_PROFILE_ID ? "agents" : "default";

/** Cache key of a context: a persistent partition, or an isolated shared context. */
const contextKey = (profileId: string, isolationKey: string | undefined, host: ExecutionHost = LOCAL_EXECUTION_HOST) =>
  isolationKey === undefined
    ? partitionKey(profileId, host)
    : JSON.stringify([profileId, null, isolationKey]);

// Chrome froze its user agent apart from the major version.
const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
  win32: "Windows NT 10.0; Win64; x64",
};

export const chromeUserAgent = (chrome: Options["chrome"]) => {
  const major = /^\d+/.exec(chrome.version)?.[0];
  const system = UA_SYSTEMS[chrome.platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
};

/** Applies the identity `mode` names (site-identity.ts) to a page's CDP session. */
export const presentIdentity = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
  mode: IdentityKind,
) => {
  const browser = await cdp.send("Browser.getVersion");
  const identity = identityFor(mode, browser, { ...host, release: NodeOS.release() });
  if (identity) {
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent: identity.userAgent,
      userAgentMetadata: {
        ...identity.userAgentMetadata,
        brands: [...identity.userAgentMetadata.brands],
        fullVersionList: [...identity.userAgentMetadata.fullVersionList],
      },
    });
  }
};

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<string, Promise<void>>();
  /** PAN-6045: the profile of each local-partition key, for the closing hook. */
  private readonly partitionProfiles = new Map<string, string>();
  /** PAN-6047: the profile of every persistent partition key, local or linked. */
  private readonly persistentProfiles = new Map<string, string>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;

  constructor(options: Options) {
    this.options = options;
  }

  private async launchOptions(profileId?: string, host: ExecutionHost = LOCAL_EXECUTION_HOST) {
    const executable = await this.options.executable();
    const env = this.options.env ?? process.env;
    // A page's override never reaches its workers, so the browser itself must name Chrome.
    const userAgent = chromeUserAgent(this.options.chrome);
    // Overdeck (PAN-6042 D-8): never launch without the address blocks (fail closed).
    let policyArgs: readonly string[] = [];
    try {
      policyArgs =
        host.kind === "linked"
          ? await this.linkedProxyArgs(host.environmentId, profileId)
          : ((await this.options.policyArgs?.({ privateNetwork: profileId === AGENT_BROWSER_PROFILE_ID })) ?? []);
    } catch (cause) {
      if (host.kind === "linked") throw cause;
      const error = new Error(
        `Overdeck could not build its browser address blocks: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      throw (await this.options.diagnose?.(executable, error)) ?? error;
    }
    // PAN-6048 D-2: only a persistent partition passes a profile id here; the shared browser passes none.
    const extensions = profileId !== undefined && isExtensionEligibleProfile(profileId);
    return {
      executable,
      env,
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        // One switch: Chromium uses only the last `--disable-blink-features`.
        "--disable-blink-features=AutomationControlled,PushMessaging",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
        ...policyArgs,
        ...(extensions ? ["--enable-unsafe-extension-debugging"] : []),
      ],
      ignoreDefaultArgs: extensions ? ["--enable-automation", "--disable-extensions"] : ["--enable-automation"],
      headless: true,
      // Full Chromium in new headless mode, not chrome-headless-shell (D-4).
      channel: "chromium",
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled({ sandbox: this.options.sandbox !== false }),
    };
  }

  /** PAN-6047 D-2: a linked partition's proxy arguments, in place of the PAC. */
  private async linkedProxyArgs(environmentId: string, profileId: string | undefined): Promise<readonly string[]> {
    if (!this.options.linkedProxy) throw new Error(LINKED_PROXY_UNAVAILABLE_MESSAGE);
    const port = await this.options.linkedProxy(environmentId, linkedPolicyClass(profileId));
    return [`--proxy-server=socks5://127.0.0.1:${port}`, "--proxy-bypass-list=<-loopback>"];
  }

  /** Gives back the `linkedProxy` reference a linked launch took. */
  private releaseLinked(host: ExecutionHost, profileId: string) {
    if (host.kind === "linked") this.options.releaseLinkedProxy?.(host.environmentId, linkedPolicyClass(profileId));
  }

  /** `name` labels the process in the engine log: its profile, or `shared`. */
  private async launch<A>(executable: string, name: string, start: (executablePath: string) => Promise<A>) {
    let release: (() => Promise<void>) | undefined;
    try {
      const launcher = await this.options.launcher?.(executable);
      release = launcher?.release;
      return await start(launcher?.path ?? executable);
    } catch (cause) {
      this.options.engineLog?.launchFailed(cause, name);
      throw (await this.options.diagnose?.(executable, cause)) ?? cause;
    } finally {
      await release?.().catch(constVoid);
    }
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const { chromium } = loadPlaywright();
        const browser = await this.launch(executable, "shared", (executablePath) =>
          chromium.launch({ ...options, executablePath }),
        );
        stubWorkerBadges(browser);
        this.options.engineLog?.attach(browser, "shared");
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts++;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return context;
    } finally {
      this.pendingSharedContexts--;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
    if (browser.contexts().length > 0) return;
    // Cleared first, so a request during the close launches a fresh browser.
    this.browser = undefined;
    await browser.close().catch(constVoid);
  }

  contextFor(profileId: string, isolationKey?: string, host: ExecutionHost = LOCAL_EXECUTION_HOST): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    // PAN-6047 D-4: the shared browser has no per-process proxy.
    if (host.kind === "linked" && profileId === INCOGNITO_BROWSER_PROFILE_ID) return Promise.reject(new Error(INCOGNITO_LINKED_MESSAGE));
    if (host.kind === "linked" && isolationKey !== undefined) return Promise.reject(new Error(ISOLATED_LINKED_MESSAGE));
    const linked = host.kind === "linked";
    const key = contextKey(profileId, isolationKey, host);
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => this.createContext(profileId, isolationKey, host))
      .then(async (context) => {
        context.on("close", () => {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          this.options.onContextClose?.(context);
        });
        for (const page of context.pages()) await page.close().catch(constVoid);
        if (this.closing) {
          await context.close().catch(constVoid);
          throw new Error("The preview browser is closed.");
        }
        // Overdeck (PAN-6042): never hand out a context without its address blocks (fail closed).
        try {
          await this.options.contextBlocks?.(context, profileId);
        } catch (cause) {
          await context.close().catch(constVoid);
          throw cause;
        }
        if (!linked) {
          await Promise.resolve()
            .then(() => this.options.onContextOpen?.(context, profileId, isolationKey))
            .catch(constVoid);
        }
        return context;
      });
    this.contexts.set(key, pending);
    if (isolationKey === undefined && !linked) this.partitionProfiles.set(key, profileId);
    if (isolationKey === undefined) this.persistentProfiles.set(key, profileId);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string, host: ExecutionHost = LOCAL_EXECUTION_HOST) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions);
    }
    const directory = partitionDirectory(this.options.profilesDir, profileId, host);
    // Overdeck (security review): profiles hold cookies and logins, so only the owner reads them.
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    await NodeFSP.chmod(directory, 0o700);
    const { executable, ...options } = await this.launchOptions(profileId, host);
    let context: BrowserContext;
    try {
      // PAN-6047 D-3: WebRTC must not gather this machine's UDP candidates.
      if (host.kind === "linked") await (this.options.prepareLinkedPartition ?? ensureWebRtcPreference)(directory);
      // PAN-8201: a profile that cannot be edited still opens.
      await dropPushSubscriptions(directory).catch(constVoid);
      const { chromium } = loadPlaywright();
      context = await this.launch(executable, profileId, (executablePath) =>
        chromium.launchPersistentContext(directory, {
          ...options,
          ...contextOptions,
          executablePath,
        }),
      );
    } catch (cause) {
      this.releaseLinked(host, profileId);
      throw cause;
    }
    // PAN-6047: a linked partition holds its SOCKS server until its context closes.
    if (host.kind === "linked") context.on("close", () => this.releaseLinked(host, profileId));
    stubWorkerBadges(context);
    this.options.engineLog?.attach(context, profileId);
    return context;
  }

  async scratchPage(options?: Parameters<Browser["newContext"]>[0]) {
    if (this.closing) throw new Error("The preview browser is closed.");
    const context = await this.sharedContext(options);
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(constVoid));
      return page;
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  /**
   * Closes the partition of `profileId` on `host` (default local) and forgets it, so the next
   * `contextFor` creates a new context. Deletes no files. Resolves true when a context was open.
   */
  async closeContext(profileId: string, host: ExecutionHost = LOCAL_EXECUTION_HOST): Promise<boolean> {
    const key = contextKey(profileId, undefined, host);
    const pending = this.contexts.get(key);
    if (!pending) return false;
    this.contexts.delete(key);
    const closing = (async () => {
      const context = await pending.catch(() => undefined);
      if (!context) return false;
      if (host.kind === "local") await this.beforeClose(context, profileId);
      await context.close().catch(constVoid);
      return true;
    })();
    // A contextFor during the close waits for it, so two Chromiums never share a profile directory.
    const settled = closing.then(constVoid);
    this.clearing.set(key, settled);
    try {
      return await closing;
    } finally {
      if (this.clearing.get(key) === settled) this.clearing.delete(key);
    }
  }

  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = contextKey(profileId, undefined);
    const existing = this.clearing.get(key);
    if (existing) return existing;
    const clearing = (async () => {
      // PAN-6047: every partition of the profile, local and linked.
      const keys = [...this.persistentProfiles].filter(([, owner]) => owner === profileId).map(([partition]) => partition);
      for (const partition of new Set([key, ...keys])) {
        const pending = this.contexts.get(partition);
        if (!pending) continue;
        this.contexts.delete(partition);
        const context = await pending.catch(() => undefined);
        await context?.close();
      }
      const entries = await NodeFSP.readdir(this.options.profilesDir).catch((): string[] => []);
      const directories = new Set([
        partitionDirectory(this.options.profilesDir, profileId, LOCAL_EXECUTION_HOST),
        ...entries.filter((entry) => isPartitionOfProfile(entry, profileId)).map((entry) => NodePath.join(this.options.profilesDir, entry)),
      ]);
      for (const directory of directories) await NodeFSP.rm(directory, { recursive: true, force: true });
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  /** Runs the closing hook, never longer than CONTEXT_CLOSING_HOOK_MS, never throwing. */
  private async beforeClose(context: BrowserContext, profileId: string) {
    const hook = this.options.onContextClosing;
    if (!hook) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CONTEXT_CLOSING_HOOK_MS);
      timer.unref?.();
    });
    await Promise.race([hook(context, profileId).catch(constVoid), bound]);
    clearTimeout(timer);
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    await Promise.allSettled(
      [...this.contexts.entries()].map(async ([key, pending]) => {
        const context = await pending;
        const profileId = this.partitionProfiles.get(key);
        if (profileId !== undefined) await this.beforeClose(context, profileId);
        return context.close();
      }),
    );
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
  }
}
