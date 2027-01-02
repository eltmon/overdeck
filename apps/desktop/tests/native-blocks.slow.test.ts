/**
 * PAN-8474 WI-6 (checkpoint CP-14.6): addresses that the server's navigation policy blocks stay blocked
 * on a real page of the built desktop app.
 *
 * Two witness servers count what reaches them: one on a port that the isolated `config.toml` names as
 * the dashboard's (a hard rule, for every profile), one on this computer's own private IPv4 address (the
 * private rule, for the agents profile). A probe page asks for both in eight ways. Nothing may arrive.
 * Two controls keep the test honest: the same page asks for a free loopback port in the same eight ways,
 * and a tab in the default profile reaches the private address.
 *
 * `.github/workflows/desktop-build.yml` runs it on Linux, macOS and Windows. Here, from the repo root,
 * with port 7825 free (close the Overdeck desktop app):
 *   npm run build && (cd apps/desktop && npx tsdown && node node_modules/electron/install.js)
 *   cd apps/desktop && VITE_DEV_SERVER_URL= VITEST_INCLUDE_SLOW=1 xvfb-run -a \
 *     npx vitest run --configLoader runner tests/native-blocks.slow.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startDesktopApp, type DesktopApp } from "./fixtures/desktop-app";
import { ownPrivateAddress, REQUEST_KINDS, startProbeSite, startWitness, type ProbeSite, type Witness } from "./fixtures/native-blocks-site";

const ALL = [...REQUEST_KINDS].sort();
const AGENT_ID = "agent-pan-1";
const BEFORE_NAVIGATION = ALL.filter((kind) => kind !== "navigation");

let app: DesktopApp;
let site: ProbeSite;
let open: Witness;
let dashboardPort: Witness;
let privateAddress: Witness;

beforeAll(async () => {
  const address = ownPrivateAddress();
  if (address === undefined) throw new Error("This computer has no private IPv4 address, so the private rule cannot be tested here.");
  [site, open, dashboardPort, privateAddress] = await Promise.all([startProbeSite(), startWitness("127.0.0.1"), startWitness("127.0.0.1"), startWitness(address)]);
  app = await startDesktopApp({
    files: {
      "config.toml": `[dashboard]\nport = ${dashboardPort.port}\n`,
      [`agents/${AGENT_ID}/state.json`]: JSON.stringify({ id: AGENT_ID, issueId: "PAN-1", role: "work", model: "none", status: "running", workspace: "" }),
    },
  });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await Promise.all([site, open, dashboardPort, privateAddress].map((server) => server?.close()));
}, 60_000);

beforeEach(() => {
  for (const server of [open, dashboardPort, privateAddress]) server.reset();
});

/** Runs the probe page in a native tab of `profileId`, which `agentId` or the operator opens, until its navigation has ended; the tab is still native then. */
async function probe(profileId: string, to: Witness, agentId?: string): Promise<void> {
  const page = site.probe(open, to);
  const tabId = await app.openNative(page.url, agentId === undefined ? { profileId } : { agentId });
  await expect.poll(() => page.told(), { timeout: 60_000, interval: 250 }).toEqual(["/done", expect.stringMatching(/^\/(left|stayed)$/)]);
  expect((await app.call("GET", `/api/browser/tabs/${tabId}`)).body).toMatchObject({ render: "desktop", profileId });
  await app.call("DELETE", `/api/browser/tabs/${tabId}`);
}

describe("blocked addresses on a native tab in the real desktop app", () => {
  it("nothing reaches the dashboard's port, and a free loopback port answers in the same tab", async () => {
    await probe("agents", dashboardPort);
    expect(open.kinds()).toEqual(BEFORE_NAVIGATION);
    expect(dashboardPort.kinds()).toEqual([]);
  }, 130_000);

  it("nothing reaches a private address from the agents profile", async () => {
    await probe("agents", privateAddress);
    expect(open.kinds()).toEqual(BEFORE_NAVIGATION);
    expect(privateAddress.kinds()).toEqual([]);
  }, 130_000);

  it("a tab that an agent opens renders natively, in the agents profile, and nothing reaches either address", async () => {
    await probe("agents", dashboardPort, AGENT_ID);
    await probe("agents", privateAddress, AGENT_ID);
    expect(open.kinds()).toEqual(BEFORE_NAVIGATION);
    expect(dashboardPort.kinds()).toEqual([]);
    expect(privateAddress.kinds()).toEqual([]);
  }, 260_000);

  it("the default profile reaches the private address in all eight ways, and not the dashboard's port", async () => {
    await probe("default", privateAddress);
    expect(privateAddress.kinds()).toEqual(ALL);
    await probe("default", dashboardPort);
    expect(dashboardPort.kinds()).toEqual([]);
  }, 260_000);
});
