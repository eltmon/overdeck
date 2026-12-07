/**
 * PAN-6050 WI-4 (P14 D-6): the desktop half of the cookie mirror. Converts between
 * Electron's `session.cookies` shape and the channel's Playwright-shaped
 * `DesktopBrowserCookie`, batches a partition's `changed` events for 100 ms into one
 * `cookiesChanged`, and serves the server's `listCookies` / `replaceCookies` /
 * `applyCookies`. Cookie values travel only on the channel (main ↔ server), never to
 * the renderer (NFR-2).
 *
 * Echoes: a change this module just applied for the server is not reported back.
 */
import type {
  DesktopBrowserCookie,
  DesktopBrowserCookieKey,
  DesktopBrowserEvent,
  DesktopBrowserPartition,
} from "@overdeck/contracts";
import type { Cookie, CookiesSetDetails } from "electron";

/** How long `changed` events are gathered before one `cookiesChanged` goes out. */
export const COOKIE_BATCH_MS = 100;
/** How long an applied change is remembered so its own `changed` event is not echoed. */
const ECHO_WINDOW_MS = 1_000;

/** The part of `session.cookies` this module uses; a fake in tests. */
export interface CookieStore {
  get(filter: Record<string, never>): Promise<Cookie[]>;
  set(details: CookiesSetDetails): Promise<void>;
  remove(url: string, name: string): Promise<void>;
  on(event: "changed", listener: (event: unknown, cookie: Cookie, cause: string, removed: boolean) => void): unknown;
}

const SAME_SITE_TO_WIRE: Record<Cookie["sameSite"], DesktopBrowserCookie["sameSite"]> = {
  strict: "Strict",
  lax: "Lax",
  no_restriction: "None",
  unspecified: "Lax",
};
const SAME_SITE_FROM_WIRE: Record<DesktopBrowserCookie["sameSite"], NonNullable<CookiesSetDetails["sameSite"]>> = {
  Strict: "strict",
  Lax: "lax",
  None: "no_restriction",
};

export function cookieKeyOf(cookie: DesktopBrowserCookieKey): string {
  return `${cookie.name}|${cookie.domain}|${cookie.path}|${cookie.partitionKey ?? ""}`;
}

/** Electron → channel. */
export function toWireCookie(cookie: Cookie): DesktopBrowserCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain ?? "",
    path: cookie.path ?? "/",
    expires: cookie.session || cookie.expirationDate === undefined ? -1 : cookie.expirationDate,
    httpOnly: cookie.httpOnly ?? false,
    secure: cookie.secure ?? false,
    sameSite: SAME_SITE_TO_WIRE[cookie.sameSite],
  };
}

/** The URL Electron needs to address a cookie. */
export function cookieUrl(cookie: Pick<DesktopBrowserCookie, "domain" | "path" | "secure">): string {
  return `${cookie.secure ? "https" : "http"}://${cookie.domain.replace(/^\./, "")}${cookie.path || "/"}`;
}

/** Channel → Electron. A domain without a leading dot is a host-only cookie, so it is not passed. */
export function toSetDetails(cookie: DesktopBrowserCookie): CookiesSetDetails {
  return {
    url: cookieUrl(cookie),
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain.startsWith(".") ? { domain: cookie.domain } : {}),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.expires >= 0 ? { expirationDate: cookie.expires } : {}),
    sameSite: SAME_SITE_FROM_WIRE[cookie.sameSite],
  };
}

export interface GuestCookiesDeps {
  /** The store of a minted partition, or null when the partition is unknown. */
  readonly storeFor: (partition: DesktopBrowserPartition) => CookieStore | null;
  readonly emit: (event: DesktopBrowserEvent) => void;
  readonly now?: () => number;
}

export interface GuestCookies {
  /** Starts reporting a partition's changes (once per partition). */
  readonly watch: (partition: DesktopBrowserPartition) => void;
  readonly list: (partition: DesktopBrowserPartition) => Promise<DesktopBrowserCookie[]>;
  readonly replace: (partition: DesktopBrowserPartition, cookies: ReadonlyArray<DesktopBrowserCookie>) => Promise<void>;
  readonly apply: (
    partition: DesktopBrowserPartition,
    set: ReadonlyArray<DesktopBrowserCookie>,
    removed: ReadonlyArray<DesktopBrowserCookieKey>,
  ) => Promise<void>;
}

const partitionId = (partition: DesktopBrowserPartition) =>
  JSON.stringify([partition.profileId, partition.environmentId, partition.incognito]);

export function createGuestCookies(deps: GuestCookiesDeps): GuestCookies {
  const now = deps.now ?? (() => Date.now());
  const watched = new Set<string>();
  /** Per partition: key → value just applied (null for a removal) and when. */
  const applied = new Map<string, Map<string, { readonly value: string | null; readonly at: number }>>();

  const remember = (id: string, key: string, value: string | null) => {
    const byKey = applied.get(id) ?? new Map();
    byKey.set(key, { value, at: now() });
    applied.set(id, byKey);
  };
  const isEcho = (id: string, key: string, value: string | null) => {
    const entry = applied.get(id)?.get(key);
    if (!entry || now() - entry.at > ECHO_WINDOW_MS) return false;
    applied.get(id)!.delete(key);
    return entry.value === value;
  };

  const setAll = async (id: string, store: CookieStore, cookies: ReadonlyArray<DesktopBrowserCookie>) => {
    for (const cookie of cookies) {
      remember(id, cookieKeyOf(cookie), cookie.value);
      await store.set(toSetDetails(cookie)).catch(() => undefined);
    }
  };
  const removeAll = async (id: string, store: CookieStore, keys: ReadonlyArray<DesktopBrowserCookieKey & { readonly secure?: boolean }>) => {
    for (const key of keys) {
      remember(id, cookieKeyOf(key), null);
      // Electron removes by URL and name; try both schemes, since a key carries no secure flag.
      await store.remove(cookieUrl({ ...key, secure: true }), key.name).catch(() => undefined);
      await store.remove(cookieUrl({ ...key, secure: false }), key.name).catch(() => undefined);
    }
  };

  return {
    watch: (partition) => {
      const id = partitionId(partition);
      if (watched.has(id)) return;
      const store = deps.storeFor(partition);
      if (!store) return;
      watched.add(id);
      let set = new Map<string, DesktopBrowserCookie>();
      let removed = new Map<string, DesktopBrowserCookieKey>();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        timer = null;
        if (set.size === 0 && removed.size === 0) return;
        deps.emit({ type: "cookiesChanged", partition, set: [...set.values()], removed: [...removed.values()] });
        set = new Map();
        removed = new Map();
      };
      store.on("changed", (_event, cookie, cause, wasRemoved) => {
        // An overwrite reports the old value's removal, then the new value; only the new value counts.
        if (wasRemoved && cause === "overwrite") return;
        const wire = toWireCookie(cookie);
        const key = cookieKeyOf(wire);
        if (isEcho(id, key, wasRemoved ? null : wire.value)) return;
        if (wasRemoved) {
          set.delete(key);
          removed.set(key, { name: wire.name, domain: wire.domain, path: wire.path });
        } else {
          removed.delete(key);
          set.set(key, wire);
        }
        timer ??= setTimeout(flush, COOKIE_BATCH_MS);
      });
    },
    list: async (partition) => {
      const store = deps.storeFor(partition);
      // No store is not an empty jar; the server must not merge against it (cookie mirror).
      if (!store) throw new Error("The partition is not open.");
      return (await store.get({})).map(toWireCookie);
    },
    replace: async (partition, cookies) => {
      const store = deps.storeFor(partition);
      if (!store) return;
      const id = partitionId(partition);
      const wanted = new Set(cookies.map(cookieKeyOf));
      const current = (await store.get({})).map(toWireCookie);
      await removeAll(id, store, current.filter((cookie) => !wanted.has(cookieKeyOf(cookie))));
      await setAll(id, store, cookies);
    },
    apply: async (partition, set, removed) => {
      const store = deps.storeFor(partition);
      if (!store) return;
      const id = partitionId(partition);
      await removeAll(id, store, removed);
      await setAll(id, store, set);
    },
  };
}
