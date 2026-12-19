/**
 * The Links Worker entry point (PAN-6707). Serves the portable-code-link forwarding pages at
 * `https://links.overdeck.ai`: `/` (saved address), `/open` (forward a link), `/links.js` (the
 * one page script, from the static asset binding) and `/healthz`. No storage, no secrets, no
 * bindings beyond `ASSETS` (PAN-6707 D-2, D-12).
 */
import { homePage, notFoundPage, openPage } from "./pages.ts"

/** The static-asset binding: the only binding this Worker has (PAN-6707 D-12). */
export interface Env {
  ASSETS?: { fetch(req: Request): Promise<Response> }
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
}

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extraHeaders } })
}

const KNOWN_PATHS = new Set(["/", "/open", "/links.js", "/healthz"])

async function linksJs(req: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return jsonResponse({ error: "not_found" }, 404)
  const res = await env.ASSETS.fetch(new Request(new URL("/links.js", req.url)))
  if (res.status !== 200) return jsonResponse({ error: "not_found" }, 404)
  return new Response(res.body, {
    status: 200,
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const method = req.method === "HEAD" ? "GET" : req.method
  const pathname = new URL(req.url).pathname

  if (!KNOWN_PATHS.has(pathname)) return notFoundPage()
  if (method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, HEAD" })

  if (pathname === "/") return homePage()
  if (pathname === "/open") return openPage()
  if (pathname === "/healthz") return jsonResponse({ ok: true }, 200)
  return linksJs(req, env)
}

export default { fetch: (req: Request, env: Env) => handle(req, env) }
