/**
 * PAN-6050 WI-28: the pages `native-compat.slow.test.ts` opens in a native desktop tab. One
 * loopback HTTP server serves a clickable page and one page per prompt P2's host path covers
 * (JS `confirm`, HTTP auth, `<select>`, `<input type=file>`).
 */
import { createServer, type Server } from "node:http";

const PAGES: Readonly<Record<string, string>> = {
  "/": `<!doctype html><title>Home</title><h1 id="heading">Native compat</h1>
<button id="go" onclick="document.title='Clicked';heading.textContent='Clicked'">Go</button>`,
  "/confirm": `<!doctype html><title>Confirm</title><button id="ask" onclick="document.title=String(confirm('Sure?'))">Ask</button>`,
  "/select": `<!doctype html><title>Select</title><select id="pick"><option>one</option><option>two</option></select>`,
  "/file": `<!doctype html><title>File</title><input id="file" type="file">`,
};

export interface NativeCompatSite {
  readonly url: (path: string) => string;
  readonly close: () => Promise<void>;
}

export async function startNativeCompatSite(): Promise<NativeCompatSite> {
  const server: Server = createServer((request, response) => {
    if (request.url === "/auth") {
      response.writeHead(401, { "www-authenticate": 'Basic realm="native-compat"' });
      response.end("Sign in");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(PAGES[request.url ?? "/"] ?? PAGES["/"]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
