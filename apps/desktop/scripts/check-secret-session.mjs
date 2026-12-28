#!/usr/bin/env node
// PAN-7803: makes the encrypted session of the Linux keyring twice and lets one side read the other.
// Run by the runtime that will run the server (the packaged app: Electron as Node). Its crypto library is not that
// of Node, and Vitest runs on Node, so a group or cipher that only Node knows is seen here and nowhere else.
import { createSecretSession } from "../../../src/lib/browser/cookie-import/secret-session.ts";

const TEXT = "check";
for (let tries = 1; ; tries += 1) {
  const [ours, theirs] = [createSecretSession(), createSecretSession()];
  const [here, there] = [ours.cipherWith(theirs.publicKey), theirs.cipherWith(ours.publicKey)];
  // One pair in 256 has no session.
  if ((!here || !there) && tries < 10) continue;
  const { parameters, value } = here.encrypt(Buffer.from(TEXT));
  if (there.decrypt(parameters, value)?.toString() !== TEXT) throw new Error("the other side cannot read the secret");
  break;
}
