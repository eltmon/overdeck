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

  it("returns null for non-key failures and empty input", () => {
    expect(classifyEmbeddingKeyFailure("You have no credits remaining.")).toBeNull()
    expect(classifyEmbeddingKeyFailure("insufficient_quota")).toBeNull()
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
