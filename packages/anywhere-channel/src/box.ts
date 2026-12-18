/// <reference path="./types/sodium-universal.d.ts" />
/**
 * The authenticated prefs box (PAN-5022 D-3): `nonce(24) || crypto_box_easy(message, nonce, recipientPublicKey,
 * senderSecretKey)`. The phone boxes its notification preferences from its link secret key for one machine to
 * that machine's public key, so only the machine can open it and opening it with the phone's link public key
 * proves which phone made it. The machine opens it with sodium-native (`src/lib/anywhere/sealed-box.ts`
 * `openBoxFrom`); `sodium-universal` resolves to sodium-native under Node and to sodium-javascript in the phone build.
 */
import sodium from 'sodium-universal';

function checkKey(key: Uint8Array, length: number, name: string): void {
  if (key.byteLength !== length) throw new Error(`${name} must be ${length} bytes`);
}

/** `nonce(24) || crypto_box_easy(message, nonce, recipientPublicKey, senderSecretKey)` (PAN-5022 D-3). */
export function boxTo(recipientPublicKey: Uint8Array, senderSecretKey: Uint8Array, message: Uint8Array): Uint8Array {
  checkKey(recipientPublicKey, sodium.crypto_box_PUBLICKEYBYTES, 'boxTo recipient public key');
  checkKey(senderSecretKey, sodium.crypto_box_SECRETKEYBYTES, 'boxTo sender secret key');
  const nonceBytes = sodium.crypto_box_NONCEBYTES;
  const out = new Uint8Array(nonceBytes + sodium.crypto_box_MACBYTES + message.byteLength);
  const nonce = out.subarray(0, nonceBytes);
  sodium.randombytes_buf(nonce);
  sodium.crypto_box_easy(out.subarray(nonceBytes), message, nonce, recipientPublicKey, senderSecretKey);
  return out;
}

/** The inverse, for tests and tools: null when malformed, tampered or from another key. Never throws. */
export function openBox(boxed: Uint8Array, senderPublicKey: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
  const nonceBytes = sodium.crypto_box_NONCEBYTES;
  if (boxed.byteLength < nonceBytes + sodium.crypto_box_MACBYTES) return null;
  if (senderPublicKey.byteLength !== sodium.crypto_box_PUBLICKEYBYTES) return null;
  if (recipientSecretKey.byteLength !== sodium.crypto_box_SECRETKEYBYTES) return null;
  const out = new Uint8Array(boxed.byteLength - nonceBytes - sodium.crypto_box_MACBYTES);
  try {
    return sodium.crypto_box_open_easy(out, boxed.subarray(nonceBytes), boxed.subarray(0, nonceBytes), senderPublicKey, recipientSecretKey)
      ? out
      : null;
  } catch {
    return null;
  }
}
