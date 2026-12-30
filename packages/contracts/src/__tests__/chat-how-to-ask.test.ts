import { describe, expect, it } from "vitest"
import { howToAskText } from "../chat-how-to-ask"

/** PAN-8019 FR-2: the text the owner posts so that the others know how to ask. */
describe("howToAskText", () => {
  it("tells a Google Chat space how a real mention looks, and the way out with a quote", () => {
    expect(howToAskText("google-chat").split("\n")).toEqual([
      "How to ask Overdeck here:",
      "1. Type @ and choose Overdeck from the list that opens. A real mention has a light background around the name.",
      "2. Write your question after it and send the message.",
      "A name that is only typed does not reach Overdeck. If no answer comes, quote your message, mention Overdeck from the list and write: please answer this.",
    ])
  })

  it("tells a Slack channel to send the question again", () => {
    expect(howToAskText("slack").split("\n")).toEqual([
      "How to ask Overdeck here:",
      "1. Type @ and choose Overdeck from the list that opens.",
      "2. Write your question after it and send the message.",
      "Overdeck does not react to a name that stays plain text. If no answer comes, send your question again with a real mention.",
    ])
  })

  it.each(["slack", "google-chat"] as const)("never writes the typed name that reaches nobody: %s", (provider) => {
    expect(howToAskText(provider)).not.toContain("@Overdeck")
  })
})
