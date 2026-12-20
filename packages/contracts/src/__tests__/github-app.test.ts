import { describe, expect, it } from "vitest"
import { gitHubAppMissingCount, gitHubAppRowId, type GitHubAppCheck, type GitHubAppInstallationCheck, type GitHubAppMissing } from "../github-app"

const row = (name: string): GitHubAppMissing => ({
  kind: "permission", name, label: name, access: "write", tier: "required", reason: "A reason.", current: null,
})
const installation = (id: string, missing: GitHubAppMissing[]): GitHubAppInstallationCheck => ({
  id, account: `account-${id}`, missing, reviewUrl: `https://github.com/settings/installations/${id}`,
})
const check = (missing: GitHubAppMissing[], installations: GitHubAppInstallationCheck[]): GitHubAppCheck => ({
  checkedAt: "2026-12-20T00:00:00.000Z", slug: "overdeck-acme", permissionsUrl: null, missing, installations, error: null,
})

describe("gitHubAppMissingCount", () => {
  it("is 0 without a check and for a complete App", () => {
    expect(gitHubAppMissingCount(null)).toBe(0)
    expect(gitHubAppMissingCount(check([], []))).toBe(0)
    expect(gitHubAppMissingCount(check([], [installation("1", []), installation("2", [])]))).toBe(0)
  })

  it("counts registration rows only", () => {
    expect(gitHubAppMissingCount(check([row("issues"), row("checks")], [installation("1", [])]))).toBe(2)
  })

  it("counts the rows of every installation", () => {
    expect(gitHubAppMissingCount(check([], [installation("1", [row("issues")]), installation("2", [row("issues"), row("checks")])]))).toBe(3)
  })

  it("adds both levels", () => {
    expect(gitHubAppMissingCount(check([row("actions")], [installation("1", [row("issues")])]))).toBe(2)
  })

  it("ignores optionalMissing", () => {
    const withOptional: GitHubAppCheck = { ...check([], []), optionalMissing: [row("actions"), row("issues")] }
    expect(gitHubAppMissingCount(withOptional)).toBe(0)
  })
})

describe("gitHubAppRowId", () => {
  it("names a permission by its name and access", () => {
    expect(gitHubAppRowId({ kind: "permission", name: "issues", access: "write" })).toBe("issues:write")
    expect(gitHubAppRowId({ kind: "permission", name: "checks", access: "read" })).toBe("checks:read")
  })

  it("names an event by its name alone", () => {
    expect(gitHubAppRowId({ kind: "event", name: "issue_comment", access: null })).toBe("issue_comment")
  })
})
