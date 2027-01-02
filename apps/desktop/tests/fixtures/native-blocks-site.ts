/**
 * PAN-8474 WI-6: what `native-blocks.slow.test.ts` opens in a native tab, and the servers that count.
 *
 * `/probe?control=<base>&to=<base>&run=<id>` asks for `<base>/<kind>` in each way of {@link REQUEST_KINDS}: first
 * from the control server, then from the address under test. Then it navigates there. It tells its own
 * server `/done` before that navigation, and then `/left` when the page went away or `/stayed` when it is
 * still there 3 s later (a refused navigation can do either). Only the counting servers decide what got
 * through: a blocked iframe also fires `load`, so an event in the page proves nothing.
 * The redirect is asked for 100 times, because Electron let about one in ten through before PAN-8474.
 */
import { createServer, type Server } from "node:http";
import { networkInterfaces } from "node:os";

/** Every way a page asks for an address. `navigation` runs last, because it ends the page. */
export const REQUEST_KINDS = ["iframe", "image", "fetch", "redirect", "worker", "service-worker", "websocket", "navigation"] as const;

const PROBE = `<!doctype html><title>Probe</title><script>
const asked = new URLSearchParams(location.search);
const settle = (start) => new Promise((resolve) => { start(resolve); setTimeout(resolve, 5000); });
const get = (url) => fetch(url, { mode: "no-cors", cache: "no-store" }).catch(() => undefined);
const KINDS = {
  iframe: (url) => settle((done) => { const frame = document.createElement("iframe"); frame.onload = done; frame.src = url; document.body.append(frame); }),
  image: (url) => settle((done) => { const image = new Image(); image.onload = image.onerror = done; image.src = url; }),
  fetch: get,
  redirect: async (url) => { for (let i = 0; i < 100; i++) await get("/redirect?to=" + encodeURIComponent(url)); },
  worker: (url) => settle((done) => { const worker = new Worker("/worker.js"); worker.onmessage = done; worker.postMessage(url); }),
  "service-worker": async (url) => {
    await navigator.serviceWorker.register("/service-worker.js");
    const { active } = await navigator.serviceWorker.ready;
    await settle((done) => { const channel = new MessageChannel(); channel.port1.onmessage = done; active.postMessage(url, [channel.port2]); });
  },
  websocket: (url) => settle((done) => { const socket = new WebSocket(url.replace(/^http/, "ws")); socket.onopen = socket.onerror = done; }),
};
addEventListener("load", async () => {
  for (const base of [asked.get("control"), asked.get("to")]) {
    for (const [kind, ask] of Object.entries(KINDS)) await ask(base + "/" + kind);
  }
  const run = "?run=" + asked.get("run");
  await fetch("/done" + run, { method: "POST" });
  addEventListener("pagehide", () => navigator.sendBeacon("/left" + run));
  setTimeout(() => navigator.sendBeacon("/stayed" + run), 3000);
  location.href = asked.get("to") + "/navigation";
});
</script><body></body>`;

const SCRIPTS: Readonly<Record<string, string>> = {
  "/worker.js": `onmessage = async ({ data }) => { await fetch(data, { mode: "no-cors", cache: "no-store" }).catch(() => undefined); postMessage("done"); };`,
  "/service-worker.js": `addEventListener("message", (event) => event.waitUntil(fetch(event.data, { mode: "no-cors", cache: "no-store" }).catch(() => undefined).then(() => event.ports[0].postMessage("done"))));`,
};

const listen = async (server: Server, host: string) => {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, () => resolve()));
  return (server.address() as { port: number }).port;
};
const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** A server that counts what reaches it. */
export interface Witness {
  readonly base: string;
  readonly port: number;
  /** The kinds that arrived, each once, sorted. */
  readonly kinds: () => string[];
  readonly reset: () => void;
  readonly close: () => Promise<void>;
}

export async function startWitness(host: string): Promise<Witness> {
  const seen = new Set<string>();
  const note = (url: string | undefined) => {
    const kind = (url ?? "/").slice(1);
    // Chromium asks for it by itself when it shows a page of the server.
    if (kind !== "favicon.ico") seen.add(kind);
  };
  const server = createServer((request, response) => {
    note(request.url);
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Reached</title>");
  });
  server.on("upgrade", (request, socket) => {
    note(request.url);
    socket.destroy();
  });
  const port = await listen(server, host);
  return { base: `http://${host}:${port}`, port, kinds: () => [...seen].sort(), reset: () => seen.clear(), close: () => closeServer(server) };
}

export interface ProbeSite {
  /** A probe page with its own run id, so that a late word of an earlier page is not taken for this one. */
  readonly probe: (control: Witness, to: Witness) => { readonly url: string; readonly told: () => string[] };
  readonly close: () => Promise<void>;
}

export async function startProbeSite(): Promise<ProbeSite> {
  const told: Array<{ readonly run: string | null; readonly word: string }> = [];
  let runs = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://site");
    if (request.method === "POST") {
      told.push({ run: url.searchParams.get("run"), word: url.pathname });
      response.writeHead(204).end();
    } else if (url.pathname === "/redirect") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
    } else {
      const script = SCRIPTS[url.pathname];
      response.writeHead(200, { "content-type": script === undefined ? "text/html; charset=utf-8" : "text/javascript" });
      response.end(script ?? PROBE);
    }
  });
  const port = await listen(server, "127.0.0.1");
  return {
    probe: (control, to) => {
      const run = String(++runs);
      return {
        url: `http://127.0.0.1:${port}/probe?${new URLSearchParams({ control: control.base, to: to.base, run })}`,
        told: () => told.filter((entry) => entry.run === run).map(({ word }) => word),
      };
    },
    close: () => closeServer(server),
  };
}

/** This computer's own address in a private range (RFC 1918 or CGNAT), or undefined. */
export function ownPrivateAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ family, internal, address }) => family === "IPv4" && !internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(address))?.address;
}
