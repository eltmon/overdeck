import { describe, expect, it } from "vitest"

import { chatQuote, slackQuoteFacts } from "../chat-quotes"

describe("chatQuote", () => {
  it("trims and cuts the text, and makes the name one line", () => {
    expect(chatQuote("  CI is red \n", " Mia\n\u202e<b>\u0007 ")).toEqual({ text: "CI is red", writer: "Mia <b>" })
    expect(chatQuote("x".repeat(9_000), "y".repeat(90))).toEqual({ text: "x".repeat(8_000), writer: "y".repeat(80) })
    // Never half of a character at the end.
    expect(chatQuote(`${"x".repeat(7_999)}\u{1F600}`, `${"y".repeat(79)}\u{1F600}`)).toEqual({ text: "x".repeat(7_999), writer: "y".repeat(79) })
  })

  it("is null for what is missing, and reads its own result the same", () => {
    for (const none of [undefined, null, 7, "", " \n"]) expect(chatQuote(none, none), String(none)).toEqual({ text: null, writer: null })
    const quote = chatQuote(`${"x".repeat(7_999)} tail`, `${"y".repeat(79)} tail`)
    expect(chatQuote(quote.text, quote.writer)).toEqual(quote)
  })
})

describe("slackQuoteFacts", () => {
  it("reads the first shared message, whatever stands before it", () => {
    const link = { from_url: "https://example.com", text: "a page", author_name: "Example" }
    for (const mark of ["is_share", "is_msg_unfurl"]) {
      const shared = { [mark]: true, text: " When does it run? ", author_name: "Mia" }
      expect(slackQuoteFacts([null, link, shared, { ...shared, text: "later" }])).toEqual({ quote: { text: "When does it run?", writer: "Mia" } })
    }
    expect(slackQuoteFacts([{ is_share: true, files: [{}] }])).toEqual({ quote: { text: null, writer: null } })
  })

  it("is no quote for anything else", () => {
    for (const none of [undefined, null, "x", {}, [], [null, 7, "x"], [{ text: "a page" }], [{ is_share: "true", text: "x" }]]) expect(slackQuoteFacts(none)).toEqual({})
  })
})
