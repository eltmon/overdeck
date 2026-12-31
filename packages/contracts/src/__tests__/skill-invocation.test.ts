import { describe, expect, it } from "vitest"
import { leadingSkillToken, rewriteLeadingSkill, sentSkillForms, skillInvocationText } from "../skill-invocation"

describe("skillInvocationText (PAN-7868)", () => {
  it("writes each form with one trailing space", () => {
    expect(skillInvocationText("docx", "slash", "start")).toBe("/docx ")
    expect(skillInvocationText("docx", "dollar", "inline")).toBe("$docx ")
    expect(skillInvocationText("docx", "sentence", "start")).toBe("Use the docx skill. ")
    expect(skillInvocationText("docx", "sentence", "inline")).toBe("use the docx skill ")
  })
})

describe("leadingSkillToken (PAN-7868)", () => {
  it("finds a leading /name, alone or before text", () => {
    expect(leadingSkillToken("/docx")).toEqual({ name: "docx", start: 0, end: 5 })
    expect(leadingSkillToken("/pan-plan now")).toEqual({ name: "pan-plan", start: 0, end: 9 })
  })

  it("skips the lines of uploaded files", () => {
    const message = "@/home/me/a b.png\n@/home/me/c.txt\n/docx go"
    const token = leadingSkillToken(message)
    expect(token?.name).toBe("docx")
    expect(message.slice(token!.start, token!.end)).toBe("/docx")
  })

  it("skips the lines of files uploaded on Windows", () => {
    const message = '@"C:/Users/Jörg Test/a.png"\n@C:/Users/me/c.txt\n/review it'
    expect(leadingSkillToken(message)?.name).toBe("review")
    expect(rewriteLeadingSkill(message, "dollar")).toBe('@"C:/Users/Jörg Test/a.png"\n@C:/Users/me/c.txt\n$review it')
  })

  it("skips the blank line a removed image leaves behind", () => {
    expect(leadingSkillToken("@/home/me/c.txt\n\n/docx go")?.name).toBe("docx")
  })

  it.each([
    "/usr/bin is missing", "/tmp/", "look at /docx", "/Docx", "/", "", "docx", "@src/a.ts\n/docx",
    "/pan status", "/pan-handoff", "/handoff now",
  ])("finds none in %j", (message) => {
    expect(leadingSkillToken(message)).toBeNull()
  })
})

describe("rewriteLeadingSkill (PAN-7868)", () => {
  it("replaces the token only and keeps the line breaks", () => {
    expect(rewriteLeadingSkill("/docx a\n\n/xlsx b", "dollar")).toBe("$docx a\n\n/xlsx b")
    expect(rewriteLeadingSkill("/docx\nmore", "sentence")).toBe("Use the docx skill.\nmore")
    expect(rewriteLeadingSkill("@/a.png\n/docx go", "sentence")).toBe("@/a.png\nUse the docx skill. go")
    expect(rewriteLeadingSkill("/docx go", "slash")).toBe("/docx go")
  })

  it("returns other text as it is", () => {
    expect(rewriteLeadingSkill("/usr/bin x", "dollar")).toBe("/usr/bin x")
  })
})

describe("sentSkillForms (PAN-7868)", () => {
  it("lists the typed text and its converted forms", () => {
    expect(sentSkillForms("/docx go")).toEqual(["/docx go", "$docx go", "Use the docx skill. go"])
  })

  it("lists only the text when no skill leads it", () => {
    expect(sentSkillForms("fix it")).toEqual(["fix it"])
  })
})
