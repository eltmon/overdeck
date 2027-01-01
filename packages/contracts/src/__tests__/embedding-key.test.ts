import { describe, expect, it } from "vitest"

import {
  classifyEmbeddingKeyFailure,
  providerKeySettingsSection,
  providerKeySettingsUrl,
} from "../index"

describe("classifyEmbeddingKeyFailure", () => {
  it("returns expired for an expired-key reason", () => {
    expect(classifyEmbeddingKeyFailure("Your API key has expired. Create a new API key to continue.")).toBe("expired")
    expect(classifyEmbeddingKeyFailure('{"code": "expired_secret_key"}')).toBe("expired")
  })

  it("returns rejected for a rejected-key reason", () => {
    expect(classifyEmbeddingKeyFailure("Incorrect API key provided: sk-proj-****abcd")).toBe("rejected")
    expect(classifyEmbeddingKeyFailure("invalid_api_key")).toBe("rejected")
  })

  it.each([
    "You have no credits remaining.",
    "insufficient_quota",
    "You exceeded your current quota, please check your plan and billing details.",
    "Insufficient credits",
    "insufficient funds",
  ])("returns no-credit for %s", (reason) => {
    expect(classifyEmbeddingKeyFailure(reason)).toBe("no-credit")
  })

  it("does not take a plain rate limit for missing credit, although it links to a billing page (PAN-8159)", () => {
    expect(classifyEmbeddingKeyFailure(
      "Rate limit reached for text-embedding-3-small on requests per min (RPM): Limit 3, Used 3. Visit https://platform.openai.com/account/rate-limits to learn more. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing.",
    )).toBeNull()
  })

  it("returns null for non-key failures and empty input", () => {
    expect(classifyEmbeddingKeyFailure("fetch failed: ECONNREFUSED")).toBeNull()
    expect(classifyEmbeddingKeyFailure("Request failed with status 401")).toBeNull()
    expect(classifyEmbeddingKeyFailure("")).toBeNull()
    expect(classifyEmbeddingKeyFailure(null)).toBeNull()
  })
})

describe("providerKeySettingsSection", () => {
  it("prefixes the provider name", () => {
    expect(providerKeySettingsSection("openai")).toBe("provider-openai")
  })
})

describe("providerKeySettingsUrl", () => {
  it("builds the settings deep link, trimming a trailing slash on the base URL", () => {
    expect(providerKeySettingsUrl("http://localhost:3011/", "openai")).toBe("http://localhost:3011/settings#provider-openai")
  })
})
