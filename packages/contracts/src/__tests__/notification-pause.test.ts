import { describe, expect, it } from "vitest"

import { NOTIFICATION_PAUSE_MAX_MS, notificationPauseUntil, parseNotificationPauseRequest } from "../index"

describe("notificationPauseUntil", () => {
  it("hour: now + 1 h", () => {
    const now = new Date("2026-12-07T10:00:00.000Z")
    expect(notificationPauseUntil("hour", now)).toBe(new Date(now.getTime() + 3_600_000).toISOString())
  })

  it("morning: 07:59 local returns 08:00 the same day", () => {
    const now = new Date(2026, 11, 7, 7, 59, 0, 0)
    const until = notificationPauseUntil("morning", now)
    expect(until).toBe(new Date(2026, 11, 7, 8, 0, 0, 0).toISOString())
  })

  it("morning: 08:00 local returns 08:00 the next day", () => {
    const now = new Date(2026, 11, 7, 8, 0, 0, 0)
    const until = notificationPauseUntil("morning", now)
    expect(until).toBe(new Date(2026, 11, 8, 8, 0, 0, 0).toISOString())
  })

  it("morning: 23:00 local returns 08:00 the next day", () => {
    const now = new Date(2026, 11, 7, 23, 0, 0, 0)
    const until = notificationPauseUntil("morning", now)
    expect(until).toBe(new Date(2026, 11, 8, 8, 0, 0, 0).toISOString())
  })

  it("indefinite: null", () => {
    expect(notificationPauseUntil("indefinite", new Date())).toBeNull()
  })
})

describe("parseNotificationPauseRequest", () => {
  const nowMs = Date.parse("2026-12-07T10:00:00.000Z")

  it("rejects a non-object body", () => {
    expect(parseNotificationPauseRequest(null, nowMs)).toEqual({
      ok: false,
      error: 'Body must be { "paused": false } or { "paused": true, "until": <ISO time> | null }',
    })
  })

  it("rejects a body whose paused is not a boolean", () => {
    expect(parseNotificationPauseRequest({ paused: "yes" }, nowMs)).toEqual({
      ok: false,
      error: 'Body must be { "paused": false } or { "paused": true, "until": <ISO time> | null }',
    })
  })

  it("accepts paused: false, ignoring other keys", () => {
    expect(parseNotificationPauseRequest({ paused: false, until: "garbage" }, nowMs)).toEqual({
      ok: true,
      request: { paused: false },
    })
  })

  it("accepts paused: true with until absent", () => {
    expect(parseNotificationPauseRequest({ paused: true }, nowMs)).toEqual({
      ok: true,
      request: { paused: true, until: null },
    })
  })

  it("accepts paused: true with until null", () => {
    expect(parseNotificationPauseRequest({ paused: true, until: null }, nowMs)).toEqual({
      ok: true,
      request: { paused: true, until: null },
    })
  })

  it("rejects a non-string until", () => {
    expect(parseNotificationPauseRequest({ paused: true, until: 123 }, nowMs)).toEqual({
      ok: false,
      error: "until must be an ISO-8601 time",
    })
  })

  it("rejects an unparseable until", () => {
    expect(parseNotificationPauseRequest({ paused: true, until: "not-a-date" }, nowMs)).toEqual({
      ok: false,
      error: "until must be an ISO-8601 time",
    })
  })

  it("rejects an until in the past", () => {
    const past = new Date(nowMs - 1000).toISOString()
    expect(parseNotificationPauseRequest({ paused: true, until: past }, nowMs)).toEqual({
      ok: false,
      error: "until must be in the future",
    })
  })

  it("rejects an until equal to now", () => {
    const sameInstant = new Date(nowMs).toISOString()
    expect(parseNotificationPauseRequest({ paused: true, until: sameInstant }, nowMs)).toEqual({
      ok: false,
      error: "until must be in the future",
    })
  })

  it("rejects an until more than 31 days ahead", () => {
    const tooFar = new Date(nowMs + NOTIFICATION_PAUSE_MAX_MS + 1000).toISOString()
    expect(parseNotificationPauseRequest({ paused: true, until: tooFar }, nowMs)).toEqual({
      ok: false,
      error: "until must be at most 31 days ahead",
    })
  })

  it("accepts and normalizes a valid future until", () => {
    const future = new Date(nowMs + 3_600_000)
    expect(parseNotificationPauseRequest({ paused: true, until: future.toISOString() }, nowMs)).toEqual({
      ok: true,
      request: { paused: true, until: future.toISOString() },
    })
  })

  it("accepts an until exactly 31 days ahead", () => {
    const future = new Date(nowMs + NOTIFICATION_PAUSE_MAX_MS)
    expect(parseNotificationPauseRequest({ paused: true, until: future.toISOString() }, nowMs)).toEqual({
      ok: true,
      request: { paused: true, until: future.toISOString() },
    })
  })
})
