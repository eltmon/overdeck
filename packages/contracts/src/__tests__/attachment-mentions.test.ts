import { describe, expect, it } from "vitest"
import { LEADING_ATTACHMENT_LINES, attachmentMention, attachmentMentionPaths, isAttachmentLine } from "../attachment-mentions"

const BARE = ["/home/me/a.png", "/home/jörg/ü.png", "C:/Users/me/a.png", "C:\\Users\\me\\a.png"]
const SPACED = ["/home/me/a b.png", "C:/Users/Jörg Test/b.png", "C:\\Users\\Jörg Test\\b.png"]

describe("attachment mentions (PAN-8238)", () => {
  it("quotes a path only when it has whitespace", () => {
    for (const path of BARE) expect(attachmentMention(path)).toBe(`@${path}`)
    for (const path of SPACED) expect(attachmentMention(path)).toBe(`@"${path}"`)
  })

  it.each([...BARE, ...SPACED])("reads back %s", (path) => {
    const mention = attachmentMention(path)
    expect(attachmentMentionPaths(mention)).toEqual([path])
    expect(attachmentMentionPaths(`look at ${mention}, please`)).toEqual([path])
    expect(isAttachmentLine(mention)).toBe(true)
    expect(isAttachmentLine(`${mention} \r`)).toBe(true)
    expect(isAttachmentLine(`${mention} please`)).toBe(false)
  })

  it("reads several in order, on lines or joined with a space", () => {
    const paths = [...SPACED, ...BARE]
    for (const separator of ["\n", " "]) {
      expect(attachmentMentionPaths(`${paths.map(attachmentMention).join(separator)}\nfirst message`)).toEqual(paths)
    }
  })

  it("cuts the punctuation of a sentence only without quotes", () => {
    expect(attachmentMentionPaths("(see @/a/b.png).")).toEqual(["/a/b.png"])
    expect(attachmentMentionPaths('see @"/a/b c.".')).toEqual(["/a/b c."])
  })

  it.each(["me@/a/b.png", "@src/a.ts", "@someone", '@"src/a b.ts"', "@C:a.png", ""])("finds none in %j", (text) => {
    expect(attachmentMentionPaths(text)).toEqual([])
    expect(isAttachmentLine(text)).toBe(false)
  })

  it("LEADING_ATTACHMENT_LINES takes the block at the start and no more", () => {
    const block = [...SPACED, ...BARE].map(attachmentMention).join("\n")
    expect(`${block}\nfirst message\n@/a/b.png`.replace(LEADING_ATTACHMENT_LINES, "")).toBe("first message\n@/a/b.png")
    expect(block.replace(LEADING_ATTACHMENT_LINES, "")).toBe("")
    expect("first message".replace(LEADING_ATTACHMENT_LINES, "")).toBe("first message")
  })
})
