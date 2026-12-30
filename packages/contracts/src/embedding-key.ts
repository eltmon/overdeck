/** Embedding-key failure classification and fix targets (PAN-6733). Pure; shared by dashboard, server and CLI. */
export type EmbeddingKeyFailure = "expired" | "rejected" | "no-credit"

/** Where the dashboard's conversation-search key came from. Never carries the key. */
export type EmbeddingKeySource =
  | { readonly kind: "env"; readonly envVar: string }
  | { readonly kind: "settings" }

const EXPIRED_RE = /expired_secret_key|api key has expired|api key (?:is )?expired/i
const REJECTED_RE = /invalid_api_key|incorrect api key|invalid api key|api key (?:was |has been )?(?:revoked|disabled|deactivated)/i
// Never `billing` or `quota` alone: OpenAI's plain rate-limit text links to a billing page (PAN-8159).
const NO_CREDIT_RE = /insufficient_quota|exceeded your current quota|no credits|insufficient (?:credits|funds)/i

export function classifyEmbeddingKeyFailure(reason: string | null | undefined): EmbeddingKeyFailure | null {
  if (!reason) return null
  if (EXPIRED_RE.test(reason)) return "expired"
  if (REJECTED_RE.test(reason)) return "rejected"
  if (NO_CREDIT_RE.test(reason)) return "no-credit"
  return null
}

/** Settings deep-link id for a provider's key row (matches PROVIDER_ROW_ID_PREFIX in ProviderManagementSection). */
export function providerKeySettingsSection(provider: string): string {
  return `provider-${provider}`
}

/** Absolute URL that opens Settings at a provider's key row. */
export function providerKeySettingsUrl(baseUrl: string, provider: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/settings#${providerKeySettingsSection(provider)}`
}
