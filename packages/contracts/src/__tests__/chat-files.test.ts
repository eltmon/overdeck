import { describe, expect, it } from "vitest"

import { CHAT_FILE_LIMITS, chatFileFacts, chatFileRef, chatFileWhyText, type ChatFileWhy, notSentLine } from "../chat-files"

const raw = (over: Partial<Parameters<typeof chatFileRef>[0]> = {}) => chatFileRef({ name: "header.png", type: "image/png", ref: "t1", ...over })

describe("chatFileRef (PAN-7891)", () => {
  it("keeps what a service says, and null for what it does not say", () => {
    expect(raw({ size: 12 })).toEqual({ name: "header.png", type: "image/png", size: 12, ref: "t1" })
    expect(chatFileRef({ name: undefined, type: 7, size: "12", ref: {} })).toEqual({ name: null, type: null, size: null, ref: null })
    for (const size of [-1, 1.5, Number.NaN]) expect(raw({ size }).size).toBeNull()
  })

  it("takes control characters and marks of direction out of a name, and cuts it", () => {
    expect(raw({ name: " a\u0000b\r\nc\u202egnp.exe\u2066 " }).name).toBe("abcgnp.exe")
    expect(raw({ name: "\n" }).name).toBeNull()
    expect(raw({ name: "x".repeat(300) }).name).toHaveLength(CHAT_FILE_LIMITS.nameChars)
    expect(raw({ name: `${"x".repeat(CHAT_FILE_LIMITS.nameChars - 1)}🚀` }).name).toBe("x".repeat(CHAT_FILE_LIMITS.nameChars - 1))
  })

  it("reads a kind without its parameters, and nothing that is no kind", () => {
    expect(raw({ type: "Text/Plain; charset=utf-8" }).type).toBe("text/plain")
    for (const type of ["", "png", "a person wrote this", "image/png\nx", `image/${"x".repeat(65)}`]) expect(raw({ type }).type, type).toBeNull()
  })

  it("has no ref for a file that cannot be loaded", () => {
    for (const ref of ["", null, "r".repeat(CHAT_FILE_LIMITS.refChars + 1)]) expect(raw({ ref }).ref).toBeNull()
    expect(raw({ why: "drive" })).toEqual({ name: "header.png", type: "image/png", size: null, ref: null, why: "drive" })
  })

  it("reads its own answer as the same ref", () => {
    for (const ref of [raw({ size: 3 }), raw({ why: "external" }), raw({ name: `${"x ".repeat(150)}` }), raw({ name: null, type: null })]) expect(chatFileRef(ref)).toEqual(ref)
  })
})

it("chatFileFacts leaves out what a message does not have", () => {
  const refs = [raw()]
  expect(chatFileFacts(0, refs)).toEqual({})
  expect(chatFileFacts(undefined, undefined)).toEqual({})
  expect(chatFileFacts(2, [])).toEqual({ files: 2 })
  expect(chatFileFacts(2, refs)).toEqual({ files: 2, fileRefs: refs })
})

it("chatFileWhyText has words for every reason", () => {
  const reasons: ChatFileWhy[] = ["drive", "external", "kind", "too_big", "too_many", "not_loaded", "no_right", "no_images", "remote", "not_approved", "outside", "missing", "empty", "secret", "service_kind", "too_long", "not_exact"]
  const texts = reasons.map(chatFileWhyText)
  expect(new Set(texts).size).toBe(reasons.length)
  expect(chatFileWhyText("too_big")).toContain(`${CHAT_FILE_LIMITS.fileBytes / 1024 / 1024} MB`)
  expect(chatFileWhyText("too_many")).toContain(`${CHAT_FILE_LIMITS.files} files and ${CHAT_FILE_LIMITS.messageBytes / 1024 / 1024} MB`)
  expect(chatFileWhyText("no_right")).toContain("Settings → Anywhere → Integrations")
})

it("notSentLine names the files, and no name formats the line or calls a person (PAN-8250)", () => {
  expect(notSentLine(["fix.patch", "*a*_b_ <users/all>.md", "``"])).toBe("Not sent with this answer: fix.patch, a b users/all .md, a file.")
  expect(notSentLine(["fix.patch"], "message")).toBe("Not sent with this message: fix.patch.")
})
