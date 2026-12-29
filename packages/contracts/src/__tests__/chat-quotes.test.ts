import { describe, expect, it } from "vitest"

import { chatQuote } from "../chat-quotes"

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
