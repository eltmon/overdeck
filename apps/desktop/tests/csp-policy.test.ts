/**
 * PAN-5759: the dashboard window's script policy and the served-file ETag.
 */

import { createHash } from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";
import { describe, expect, it } from "vitest";

import { dashboardScriptPolicy, inlineScriptHashes, servedFileEtag } from "../src/csp-policy.js";

const INDEX_HTML = Path.resolve(__dirname, "../../../src/dashboard/frontend/index.html");
/** The file as checked out: CRLF on a Windows runner (core.autocrlf), LF elsewhere. */
const rawHtml = FS.readFileSync(INDEX_HTML, "utf8");
/** The same file with LF endings, which is what the HTML parser hashes. */
const html = rawHtml.replace(/\r\n?/g, "\n");

/** Cut each plain `<script>` body independently of the builder's regex. */
function plainScriptBodies(source: string): string[] {
  return source
    .split("<script>")
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf("</script>")));
}

function sha256Source(text: string): string {
  return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

describe("inlineScriptHashes", () => {
  it("hashes the three inline boot scripts of the real index.html", () => {
    const bodies = plainScriptBodies(html);
    expect(bodies).toHaveLength(3);

    const hashes = inlineScriptHashes(html);
    expect(hashes).toHaveLength(3);
    expect(hashes).toEqual(bodies.map(sha256Source));
    for (const hash of hashes) expect(hash.startsWith("'sha256-")).toBe(true);
  });

  it("gives the same hashes for a CRLF copy of the file", () => {
    expect(inlineScriptHashes(html.replace(/\n/g, "\r\n"))).toEqual(inlineScriptHashes(html));
  });

  it("gives the same hashes for the file as checked out on this platform", () => {
    expect(inlineScriptHashes(rawHtml)).toEqual(inlineScriptHashes(html));
  });

  it("skips a script with a src attribute but not one with data-src", () => {
    expect(inlineScriptHashes('<script type="module" src="/a.js"></script>')).toEqual([]);
    expect(inlineScriptHashes('<script data-src="x">a</script>')).toEqual([sha256Source("a")]);
  });

  it("returns the same result on repeated calls", () => {
    expect(inlineScriptHashes(html)).toEqual(inlineScriptHashes(html));
  });
});

describe("servedFileEtag", () => {
  it("matches the ETag the dashboard server sent for a 9959-byte index.html", () => {
    expect(servedFileEtag(9959, 1796324158465)).toBe('"26e7-1a23d436c01"');
  });
});

describe("dashboardScriptPolicy", () => {
  it("has no hash sources for a document with no inline scripts", () => {
    expect(dashboardScriptPolicy("")).toBe(
      "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'",
    );
  });

  it("puts the three hashes between 'self' and 'wasm-unsafe-eval' for the real file", () => {
    const hashes = plainScriptBodies(html).map(sha256Source).join(" ");
    expect(dashboardScriptPolicy(html)).toBe(
      `script-src 'self' ${hashes} 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'`,
    );
  });
});
