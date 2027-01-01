/** PAN-8315 WI-5: when the desktop app may ask its own questions. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeViewState } from "@overdeck/contracts";
import { mayAskAutoStart, mayShowWindowsNotice, readHomeView } from "../src/first-questions.js";

const at = "2026-12-31T10:00:00.000Z";
const NEW: HomeViewState = { view: "simple", choice: null, answered: false, offerSimple: false };
const CHOSE_ALL: HomeViewState = { view: "everything", choice: { view: "everything", at }, answered: false, offerSimple: false };
const CHOSE_SIMPLE: HomeViewState = { view: "simple", choice: { view: "simple", at }, answered: true, offerSimple: false };
const EXISTING: HomeViewState = { view: "everything", choice: null, answered: false, offerSimple: false };

describe("the rules", () => {
  it.each<[string, HomeViewState | null, boolean, boolean]>([
    ["a new Overdeck", NEW, false, false],
    ["a new Overdeck after the first answer", { ...NEW, answered: true }, true, false],
    ["Show everything before the first answer", CHOSE_ALL, false, true],
    ["Show everything after the first answer", { ...CHOSE_ALL, answered: true }, true, true],
    ["back to the simple view after the first answer", CHOSE_SIMPLE, true, false],
    ["an Overdeck that was in use before", EXISTING, true, true],
    ["a server that cannot say", null, true, true],
  ])("%s", (_name, state, autoStart, windowsNotice) => {
    expect(mayAskAutoStart(state)).toBe(autoStart);
    expect(mayShowWindowsNotice(state)).toBe(windowsNotice);
  });
});

describe("readHomeView", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("reads the answer of the server", async () => {
    const get = vi.fn(async () => Response.json(NEW));
    expect(await readHomeView(get)).toEqual(NEW);
    expect(get).toHaveBeenCalledWith("/api/home-view", { signal: expect.any(AbortSignal) });
  });

  it.each<[string, () => Promise<Response>]>([
    ["an older server", async () => Response.json({ error: "Not found" }, { status: 404 })],
    ["the page of an older server", async () => new Response("<!doctype html>")],
    ["another body", async () => Response.json({ view: "other" })],
    ["no connection", async () => { throw new TypeError("fetch failed"); }],
  ])("gives null for %s", async (_name, get) => {
    expect(await readHomeView(get)).toBeNull();
  });

  it("waits for a server that is busy after its start, and gives null after 30 seconds", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    void readHomeView((_path, { signal }) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    })).then(done);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(null);
  });
});
