import { describe, expect, it } from "vitest"
import {
  ISSUE_TITLE_MAX_CHARS,
  TTS_UTTERANCE_MAX_CHARS,
  issueRefWithTitle,
  truncateIssueTitle,
  withIssueTitle,
  withSpokenIssueTitle,
} from "../issue-title"

const EIGHTY_CHAR_TITLE = "Browser stream protocol replace the polling transport with binary WebSocket feed"

describe("truncateIssueTitle", () => {
  it("collapses whitespace runs", () => {
    expect(truncateIssueTitle("Fix\n  the   login")).toBe("Fix the login")
  })

  it("truncates an 80-char title to at most 60 chars ending in …", () => {
    expect(EIGHTY_CHAR_TITLE.length).toBe(80)
    const truncated = truncateIssueTitle(EIGHTY_CHAR_TITLE)
    expect(truncated.length).toBeLessThanOrEqual(ISSUE_TITLE_MAX_CHARS)
    expect(truncated.endsWith("…")).toBe(true)
    expect(truncated).toBe("Browser stream protocol replace the polling transport with…")
  })
})

describe("issueRefWithTitle", () => {
  it("includes the title when present", () => {
    expect(issueRefWithTitle("PAN-6038", "Browser stream protocol")).toBe("PAN-6038 (Browser stream protocol)")
  })

  it("returns just the upper-cased id when the title is missing", () => {
    expect(issueRefWithTitle("pan-6038", undefined)).toBe("PAN-6038")
  })
})

describe("withIssueTitle", () => {
  it("stamps the title after the issue id", () => {
    expect(withIssueTitle("Verification failed for PAN-6038 at typecheck", "PAN-6038", "Browser stream protocol")).toBe(
      "Verification failed for PAN-6038 (Browser stream protocol) at typecheck",
    )
  })

  it("stamps only the standalone upper-case id, not a lower-case agent-id substring", () => {
    expect(withIssueTitle("agent-pan-6038 on PAN-6038 is waiting for input", "PAN-6038", "Browser stream protocol")).toBe(
      "agent-pan-6038 on PAN-6038 (Browser stream protocol) is waiting for input",
    )
  })

  it("leaves the text unchanged when the id is a prefix of a longer token", () => {
    expect(withIssueTitle("Deploy for PAN-60381 done", "PAN-6038", "Browser stream protocol")).toBe(
      "Deploy for PAN-60381 done",
    )
  })

  it("leaves the text unchanged when the title is missing or blank", () => {
    expect(withIssueTitle("Deploy for PAN-6038 done", "PAN-6038", undefined)).toBe("Deploy for PAN-6038 done")
    expect(withIssueTitle("Deploy for PAN-6038 done", "PAN-6038", "   ")).toBe("Deploy for PAN-6038 done")
  })

  it("works for a non-PAN tracker prefix", () => {
    expect(withIssueTitle("MIN-663 merged", "MIN-663", "Kaia onboarding")).toBe("MIN-663 (Kaia onboarding) merged")
  })

  it("is idempotent when its own output is fed back in", () => {
    const stamped = withIssueTitle("Verification failed for PAN-6038 at typecheck", "PAN-6038", "Browser stream protocol")
    expect(withIssueTitle(stamped, "PAN-6038", "Browser stream protocol")).toBe(stamped)
  })

  it("stamps only the first mention when a later mention is already stamped", () => {
    expect(
      withIssueTitle(
        "PAN-6038 failed; PAN-6038 (Browser stream protocol) retried",
        "PAN-6038",
        "Browser stream protocol",
      ),
    ).toBe("PAN-6038 (Browser stream protocol) failed; PAN-6038 (Browser stream protocol) retried")
  })

  it("stamps only the first mention of a repeated bare id", () => {
    expect(withIssueTitle("PAN-6038 failed; PAN-6038 retried", "PAN-6038", "Browser stream protocol")).toBe(
      "PAN-6038 (Browser stream protocol) failed; PAN-6038 retried",
    )
  })
})

describe("withSpokenIssueTitle", () => {
  it("stamps the spoken title after the spoken id", () => {
    expect(withSpokenIssueTitle("pan 6038 has been merged", "PAN-6038", "Browser stream protocol")).toBe(
      "pan 6038, Browser stream protocol, has been merged",
    )
  })

  it("omits the trailing comma when the id is at the end of the utterance", () => {
    expect(withSpokenIssueTitle("Merge approved for pan 6038", "PAN-6038", "Browser stream protocol")).toBe(
      "Merge approved for pan 6038, Browser stream protocol",
    )
  })

  it("never adds parentheses or an ellipsis", () => {
    const result = withSpokenIssueTitle("pan 6038 has been merged", "PAN-6038", "Browser stream protocol")
    expect(result).not.toContain("(")
    expect(result).not.toContain("…")
  })

  it("is idempotent across repeated mentions, stamping only the first", () => {
    expect(
      withSpokenIssueTitle(
        "pan 6038 failed; pan 6038, Browser stream protocol, retried",
        "PAN-6038",
        "Browser stream protocol",
      ),
    ).toBe("pan 6038, Browser stream protocol, failed; pan 6038, Browser stream protocol, retried")
  })

  it("keeps a complete short title even though it is under 10 characters shorter than the budget cutoff (CodeRabbit)", () => {
    expect(withSpokenIssueTitle("pan 6038 has been merged", "PAN-6038", "Fix login")).toBe(
      "pan 6038, Fix login, has been merged",
    )
  })

  it("cuts an 80-char title at a word boundary to at most 60 spoken chars, no ellipsis", () => {
    const result = withSpokenIssueTitle("pan 6038 has been merged", "PAN-6038", EIGHTY_CHAR_TITLE)
    const spokenTitle = result.slice("pan 6038, ".length, result.indexOf(", has been merged"))
    expect(spokenTitle.length).toBeLessThanOrEqual(ISSUE_TITLE_MAX_CHARS)
    expect(spokenTitle.endsWith("…")).toBe(false)
    expect(result.endsWith(" ")).toBe(false)
  })

  it("fits a long utterance and a long title within the 140-char TTS budget, keeping the tail intact", () => {
    const strikeUtterance =
      "pan 6038 strike approved; merging in 5 minutes ahead of the queue; pan merge cancel pan 6038 to abort"
    expect(strikeUtterance.length).toBe(101)
    const result = withSpokenIssueTitle(strikeUtterance, "PAN-6038", EIGHTY_CHAR_TITLE)
    expect(result.length).toBeLessThanOrEqual(TTS_UTTERANCE_MAX_CHARS)
    expect(result.endsWith("pan merge cancel pan 6038 to abort")).toBe(true)
  })

  it("returns the utterance unchanged when fewer than 10 title characters would fit", () => {
    const longUtterance = `pan 6038 ${"x".repeat(135 - "pan 6038 ".length)}`
    expect(longUtterance.length).toBe(135)
    expect(withSpokenIssueTitle(longUtterance, "PAN-6038", "Browser stream protocol")).toBe(longUtterance)
  })

  it("returns the utterance unchanged when the title is missing", () => {
    expect(withSpokenIssueTitle("pan 6038 has been merged", "PAN-6038", undefined)).toBe("pan 6038 has been merged")
  })

  it("returns the utterance unchanged when the id does not occur", () => {
    expect(withSpokenIssueTitle("Something else happened", "PAN-6038", "Browser stream protocol")).toBe(
      "Something else happened",
    )
  })
})
