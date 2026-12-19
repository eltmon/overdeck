import { describe, expect, it } from "vitest"

import {
  codeLinkCloneUrl,
  codeLinkHostLabel,
  codeLinkUrl,
  codeLinkWebUrl,
  isSafeLinkRef,
  isSafeRepoKey,
  isSafeRepoRelativePath,
  normalizeRepoKey,
  PORTABLE_LINK_BASE,
  repoKeyFromRemoteUrl,
  repoKeysEqual,
} from "../code-link"

describe("repoKeyFromRemoteUrl", () => {
  it("parses scp-form remotes and keeps the path's case", () => {
    expect(repoKeyFromRemoteUrl("git@github.com:Acme/Widget.git")).toBe("github.com/Acme/Widget")
  })

  it("drops credentials, www. and .git from https remotes", () => {
    expect(repoKeyFromRemoteUrl("https://user:tok@www.github.com/acme/widget.git")).toBe("github.com/acme/widget")
  })

  it("drops the port of ssh remotes and keeps nested groups", () => {
    expect(repoKeyFromRemoteUrl("ssh://git@gitlab.example.com:2222/g/sub/r.git")).toBe("gitlab.example.com/g/sub/r")
  })

  it("lowercases the host", () => {
    expect(repoKeyFromRemoteUrl("https://GitHub.COM/acme/widget")).toBe("github.com/acme/widget")
  })

  it("returns null for local-path remotes", () => {
    expect(repoKeyFromRemoteUrl("/srv/git/x.git")).toBeNull()
    expect(repoKeyFromRemoteUrl("../x")).toBeNull()
    expect(repoKeyFromRemoteUrl("file:///x")).toBeNull()
  })

  it("returns null for a GitHub URL without a repository segment", () => {
    expect(repoKeyFromRemoteUrl("https://github.com/acme")).toBeNull()
  })

  it("returns null for option-like and dot-segment input", () => {
    expect(repoKeyFromRemoteUrl("-uhttps://github.com/a/b")).toBeNull()
    expect(repoKeyFromRemoteUrl("git@example.com:a/../b")).toBeNull()
  })
})

describe("normalizeRepoKey", () => {
  it("normalises a bare key", () => {
    expect(normalizeRepoKey("GitHub.com/acme/widget.git")).toBe("github.com/acme/widget")
    expect(normalizeRepoKey("www.gitlab.com/g/sub/r/")).toBe("gitlab.com/g/sub/r")
  })

  it("normalises a remote URL", () => {
    expect(normalizeRepoKey("git@github.com:acme/widget.git")).toBe("github.com/acme/widget")
  })

  it("rejects invalid keys", () => {
    expect(normalizeRepoKey("github.com")).toBeNull()
    expect(normalizeRepoKey("/github.com/a/b")).toBeNull()
    expect(normalizeRepoKey("github.com/a/b c")).toBeNull()
  })
})

describe("isSafeRepoKey and repoKeysEqual", () => {
  it("accepts normalised keys and rejects dot segments", () => {
    expect(isSafeRepoKey("github.com/o/r")).toBe(true)
    expect(isSafeRepoKey("git.example.com/team")).toBe(true)
    expect(isSafeRepoKey("github.com/o/..")).toBe(false)
    expect(isSafeRepoKey("GitHub.com/o/r")).toBe(false)
  })

  it("compares case-insensitively", () => {
    expect(repoKeysEqual("github.com/Acme/Widget", "github.com/acme/widget")).toBe(true)
    expect(repoKeysEqual("github.com/acme/widget", "github.com/acme/other")).toBe(false)
  })
})

describe("isSafeRepoRelativePath", () => {
  it("accepts the root and plain relative paths", () => {
    expect(isSafeRepoRelativePath("")).toBe(true)
    expect(isSafeRepoRelativePath("src/a.ts")).toBe(true)
  })

  it("rejects traversal, absolute, empty and dot segments, and backslashes", () => {
    expect(isSafeRepoRelativePath("../a")).toBe(false)
    expect(isSafeRepoRelativePath("/a")).toBe(false)
    expect(isSafeRepoRelativePath("a//b")).toBe(false)
    expect(isSafeRepoRelativePath("a/./b")).toBe(false)
    expect(isSafeRepoRelativePath("a\\b")).toBe(false)
    expect(isSafeRepoRelativePath("a/\nb")).toBe(false)
  })
})

describe("isSafeLinkRef", () => {
  it("accepts shas and branch names", () => {
    expect(isSafeLinkRef("0123456789abcdef0123456789abcdef01234567")).toBe(true)
    expect(isSafeLinkRef("feature/pan-6657")).toBe(true)
  })

  it("rejects option-like, range and reflog refs", () => {
    expect(isSafeLinkRef("-x")).toBe(false)
    expect(isSafeLinkRef("a..b")).toBe(false)
    expect(isSafeLinkRef("HEAD@{1}")).toBe(false)
    expect(isSafeLinkRef("main/")).toBe(false)
    expect(isSafeLinkRef("main.lock")).toBe(false)
  })
})

describe("codeLinkUrl", () => {
  it("builds the exact link with parameters in order", () => {
    expect(codeLinkUrl({ repo: "github.com/o/r", path: "src/a.ts", line: 42, ref: "abc" })).toBe(
      "http://localhost:3011/open?repo=github.com%2Fo%2Fr&path=src%2Fa.ts&line=42&ref=abc",
    )
  })

  it("omits the path parameter for the repo root", () => {
    expect(codeLinkUrl({ repo: "github.com/o/r", path: "" })).toBe(`${PORTABLE_LINK_BASE}/open?repo=github.com%2Fo%2Fr`)
  })

  it("includes the column and accepts another base", () => {
    expect(codeLinkUrl({ repo: "github.com/o/r", path: "a", line: 1, column: 5 }, "https://x.test/")).toBe(
      "https://x.test/open?repo=github.com%2Fo%2Fr&path=a&line=1&column=5",
    )
  })
})

describe("forge helpers", () => {
  it("links to the GitHub blob at the ref and line", () => {
    expect(codeLinkWebUrl({ repo: "github.com/o/r", path: "src/a.ts", line: 42, ref: "abc" })).toBe(
      "https://github.com/o/r/blob/abc/src/a.ts#L42",
    )
  })

  it("links to the GitLab blob at HEAD without a ref", () => {
    expect(codeLinkWebUrl({ repo: "gitlab.com/g/sub/r", path: "a b.ts" })).toBe(
      "https://gitlab.com/g/sub/r/-/blob/HEAD/a%20b.ts",
    )
  })

  it("links to the repo home for the root and for other hosts", () => {
    expect(codeLinkWebUrl({ repo: "github.com/o/r", path: "" })).toBe("https://github.com/o/r")
    expect(codeLinkWebUrl({ repo: "git.example.com/t/r", path: "a.ts", line: 3 })).toBe("https://git.example.com/t/r")
  })

  it("builds the clone URL and host label", () => {
    expect(codeLinkCloneUrl("github.com/acme/widget")).toBe("https://github.com/acme/widget.git")
    expect(codeLinkHostLabel("github.com/acme/widget")).toBe("GitHub")
    expect(codeLinkHostLabel("gitlab.com/g/r")).toBe("GitLab")
    expect(codeLinkHostLabel("git.example.com/t/r")).toBe("git.example.com")
  })
})
