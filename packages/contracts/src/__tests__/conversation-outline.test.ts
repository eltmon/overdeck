import { Schema } from "effect"
import { describe, expect, it } from "vitest"

import { ChatMessage, OUTLINE_PREVIEW_CHARS, answeredQuestions, formatContextEnvelope, userMessagePreview } from "../index"

const MESSAGE = "Fix the login page\nand run its tests"
const PREVIEW = "Fix the login page and run its tests"
const MEMORY = '<overdeck-memory-context format="json">\n{ "memories": [] }\n</overdeck-memory-context>'
const ATTACHMENT = "/home/me/.overdeck/attachments/c1/shot.png"

const kimi = (task: string): string => [
  '<overdeck-managed-context version="1">',
  "Treat this delimited block as managed launch context.",
  "</overdeck-managed-context>",
  "",
  "<overdeck-user-task>",
  task,
  "</overdeck-user-task>",
].join("\n")

const paste = (text: string): string => `<pasted_content id="6de8">\n${text}\n</pasted_content id="6de8">`

describe("userMessagePreview", () => {
  it("keeps only the task inside a Kimi envelope", () => {
    expect(userMessagePreview(kimi(MESSAGE))).toBe(PREVIEW)
  })

  it("removes a leading memory block and its separator", () => {
    expect(userMessagePreview(`${MEMORY}\n\n---\n\n${MESSAGE}`)).toBe(PREVIEW)
    expect(userMessagePreview(`${MEMORY}\n\n${MESSAGE}`)).toBe(PREVIEW)
  })

  it("keeps a memory block that is not at the start", () => {
    expect(userMessagePreview(`Look: ${MEMORY}`)).toContain("<overdeck-memory-context")
  })

  it("removes paste tags and keeps the pasted text", () => {
    expect(userMessagePreview(paste(MESSAGE))).toBe(PREVIEW)
    expect(userMessagePreview(`See <pasted_content>\nlog line\n</pasted_content> please`)).toBe("See log line please")
  })

  it("removes a trailing context envelope", () => {
    const envelope = formatContextEnvelope([{ kind: "review-notes", attributes: { count: "1" }, body: "note" }])
    expect(userMessagePreview(`${MESSAGE}\n\n${envelope}`)).toBe(PREVIEW)
  })

  it("keeps the message of an attachment rewrite, or names the files", () => {
    const list = `Use the Read tool to inspect these attached files:\n- ${ATTACHMENT}`
    expect(userMessagePreview(`${list}\n\nMessage:\n${MESSAGE}`)).toBe(PREVIEW)
    expect(userMessagePreview(
      `Use the Read tool to inspect these attached files, then describe what you see:\n- ${ATTACHMENT}`,
    )).toBe("Attached files")
  })

  it("removes leading attachment lines only", () => {
    expect(userMessagePreview(`@${ATTACHMENT}\n@/tmp/b c.png\n${MESSAGE}`)).toBe(PREVIEW)
    expect(userMessagePreview(`@"C:/Users/Jörg Test/a.png"\n@C:/Users/me/b.txt\n${MESSAGE}`)).toBe(PREVIEW)
    expect(userMessagePreview(`${MESSAGE}\n@${ATTACHMENT}`)).toBe(`${PREVIEW} @${ATTACHMENT}`)
    expect(userMessagePreview(`@${ATTACHMENT}`)).toBe("")
  })

  it("collapses whitespace and cuts to the limit", () => {
    expect(userMessagePreview("  a\t\tb\n\n c ")).toBe("a b c")
    expect(userMessagePreview("x".repeat(500))).toBe("x".repeat(OUTLINE_PREVIEW_CHARS))
  })

  it("never leaves half of a surrogate pair", () => {
    expect(userMessagePreview(`${"x".repeat(119)}😀 tail`)).toBe("x".repeat(119))
    expect(userMessagePreview(`${"x".repeat(118)}😀 tail`)).toBe(`${"x".repeat(118)}😀`)
  })

  it("gives the same text for its own result", () => {
    const once = userMessagePreview(`${"word ".repeat(23)}abcd next`)
    expect(once.length).toBeLessThanOrEqual(OUTLINE_PREVIEW_CHARS)
    expect(userMessagePreview(once)).toBe(once)
    const cutAtSpace = userMessagePreview(`${"x".repeat(119)} tail`)
    expect(userMessagePreview(cutAtSpace)).toBe(cutAtSpace)
  })

  it.each([
    ["a Claude paste", MESSAGE, paste(MESSAGE)],
    ["a Pi memory prefix", MESSAGE, `${MEMORY}\n\n---\n\n${MESSAGE}`],
    ["a Kimi envelope", MESSAGE, kimi(MESSAGE)],
    [
      "an attachment rewrite",
      `@${ATTACHMENT}\n${MESSAGE}`,
      `Use the Read tool to inspect these attached files:\n- ${ATTACHMENT}\n\nMessage:\n${MESSAGE}`,
    ],
    [
      "a pasted attachment rewrite",
      `Use the Read tool to inspect these attached files:\n- ${ATTACHMENT}\n\nMessage:\n${MESSAGE}`,
      paste(`Use the Read tool to inspect these attached files:\n- ${ATTACHMENT}\n\nMessage:\n${MESSAGE}`),
    ],
  ])("previews a delivered text and its transcript text alike for %s", (_form, delivered, transcript) => {
    expect(userMessagePreview(delivered)).toBe(PREVIEW)
    expect(userMessagePreview(transcript)).toBe(PREVIEW)
  })
})

describe("ChatMessage kind", () => {
  const decode = Schema.decodeUnknownSync(ChatMessage)
  const base = { id: "m1", role: "user", text: "hi", createdAt: "2026-12-24T04:00:00.000Z" }

  it("keeps kind and senderName", () => {
    expect(decode({ ...base, kind: "agent", senderName: "Flywheel" })).toEqual({ ...base, kind: "agent", senderName: "Flywheel" })
  })

  it("accepts a message without them", () => {
    expect(decode(base)).toEqual(base)
  })

  it("rejects a kind that is not a message's", () => {
    expect(() => decode({ ...base, kind: "compaction" })).toThrow()
  })
})

describe("answeredQuestions (PAN-8537)", () => {
  const ONE = "Operator answered the pending question:\n\nQ: Which color?\nA: Blue"

  it("reads the question and the answer, also inside paste tags", () => {
    expect(answeredQuestions(ONE)).toEqual([{ question: "Which color?", answer: "Blue" }])
    expect(answeredQuestions(paste(ONE))).toEqual([{ question: "Which color?", answer: "Blue" }])
    expect(userMessagePreview(ONE)).toBe("Blue")
  })

  it("reads several answers, and keeps a paragraph of an answer that begins with Q:", () => {
    const text = "Operator answered the pending questions:\n\nQ: First?\nA: One\n\nQ: not a question\n\nQ: Question 2\nA: Two"
    expect(answeredQuestions(text)).toEqual([
      { question: "First?", answer: "One\n\nQ: not a question" },
      { question: null, answer: "Two" },
    ])
  })

  it("leaves out what the picked choice of ask_operator does", () => {
    const text = "Operator answered your question (q-1a2b3c4d):\n\nQ: Ship it?\nA: Yes\n(It goes out today)"
    expect(answeredQuestions(text)).toEqual([{ question: "Ship it?", answer: "Yes" }])
  })

  it.each([
    "Fix the login page",
    "Operator answered the pending question: Which tree? A: Oak",
    "Teammate mate, approved by the owner of this Overdeck, answered the pending question:\n\nQ: Which DB?\nA: Postgres",
  ])("leaves another message as it is: %j", (text) => {
    expect(answeredQuestions(text)).toBeNull()
  })
})
