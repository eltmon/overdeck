#!/usr/bin/env node
// PAN-7253: asks the spawn helper script at argv[2] for one program and exits 0 when the answer is right.
// Run by the runtime that will run the server (the packaged app: Electron as Node), with the flags of
// `launch()` in src/lib/spawn-helper/client.ts.
import { spawn } from "node:child_process";

const helper = spawn(process.execPath, ["--expose-gc", "--max-semi-space-size=1", process.argv[2]], {
  stdio: ["pipe", "pipe", "inherit"],
});
const fail = (reason) => {
  console.error(`[check-spawn-helper] ${reason}`);
  helper.kill();
  process.exit(1);
};
helper.on("error", (error) => fail(error.message)).on("exit", (code) => fail(`it ended with code ${code}`));
const limit = setTimeout(() => fail("no answer within 20 s"), 20_000);

const request = Buffer.from(JSON.stringify({
  id: 1, file: process.execPath, args: ["-p", "6 * 7"], options: { env: process.env, timeout: 15_000 },
}));
const lengths = Buffer.alloc(12);
lengths.writeUInt32LE(request.length, 0);
helper.stdin.write(Buffer.concat([lengths, request]));

let data = Buffer.alloc(0);
helper.stdout.on("data", (chunk) => {
  data = Buffer.concat([data, chunk]);
  if (data.length < 12) return;
  const [header, out] = [data.readUInt32LE(0), data.readUInt32LE(4)];
  if (data.length < 12 + header + out) return;
  const answer = data.toString("utf8", 12 + header, 12 + header + out).trim();
  if (answer !== "42") fail(`unexpected answer: ${data.toString("utf8", 12)}`);
  clearTimeout(limit);
  helper.removeAllListeners("exit");
  helper.stdin.end();
});
