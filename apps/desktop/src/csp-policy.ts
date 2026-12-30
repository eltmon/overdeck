/**
 * The dashboard window's script policy (PAN-5759). Pure: the only import is
 * node:crypto, so main.ts, Vitest and the test-e2e Playwright spec all use
 * this one function.
 */
import { createHash } from "node:crypto";

const SRC_ATTRIBUTE = /(?:^|\s)src\s*=/i;

/** The HTML parser normalises newlines before a script's text is hashed. */
function normaliseNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** 'sha256-…' for each inline <script> (no src attribute), in document order. */
export function inlineScriptHashes(html: string): string[] {
  // <script …>text</script>, scanned left to right so a "<script" inside a
  // script's text is part of that text. A regex literal evaluates to a fresh
  // object per call; a shared /g regex would keep lastIndex between calls.
  const scriptElement = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const hashes: string[] = [];
  for (let match = scriptElement.exec(html); match !== null; match = scriptElement.exec(html)) {
    const [, attributes, text] = match;
    if (SRC_ATTRIBUTE.test(attributes)) continue;
    const digest = createHash("sha256").update(normaliseNewlines(text), "utf8").digest("base64");
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes;
}

/**
 * FR-3: the ETag the dashboard server (effect/http/Etag.ts) sends for a file,
 * "<size hex>-<mtime ms hex>" in double quotes. Pass mtime.getTime() of stat({ bigint: true }),
 * which cuts the fraction off as the server does; a plain stat() rounds it, so half of all files would not match.
 */
export function servedFileEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${mtimeMs.toString(16)}"`;
}

/** The full script policy for a dashboard document (FR-1). */
export function dashboardScriptPolicy(html: string): string {
  const scriptSrc = ["'self'", ...inlineScriptHashes(html), "'wasm-unsafe-eval'"].join(" ");
  return [`script-src ${scriptSrc}`, "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'"].join("; ");
}
