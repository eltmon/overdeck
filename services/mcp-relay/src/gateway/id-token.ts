// PAN-6243 WI-10 (FR-2): the gateway's ES256 id_token signer. The P-256 key
// lives at <MCP_RELAY_DATA_DIR>/gateway/id-token-key.pem (PKCS#8, file 0600,
// directory 0700); a missing file is generated once. The key id is the RFC
// 7638 JWK thumbprint, so the same file always publishes the same kid.

import { type KeyObject, createHash, createPrivateKey, createPublicKey, generateKeyPair, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { writeSecretFile } from '../control-tls.ts';
import type { IdTokenSigner } from './context.ts';

const generateKeyPairAsync = promisify(generateKeyPair);

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

async function loadOrCreateKey(path: string): Promise<KeyObject> {
  let pem: string;
  try {
    pem = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const { privateKey } = await generateKeyPairAsync('ec', { namedCurve: 'P-256' });
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await writeSecretFile(path, pem);
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('the id_token key file must hold an EC P-256 private key');
  }
  return key;
}

export async function loadIdTokenSigner(path: string): Promise<IdTokenSigner> {
  const key = await loadOrCreateKey(path);
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  const x = String(jwk.x);
  const y = String(jwk.y);
  const kid = b64u(createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest());
  const publicJwk = { kty: 'EC', crv: 'P-256', x, y, use: 'sig', alg: 'ES256', kid };
  const header = b64u(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));

  return {
    jwks: () => ({ keys: [{ ...publicJwk }] }),
    sign(claims) {
      const data = `${header}.${b64u(JSON.stringify(claims))}`;
      const signature = sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
      return `${data}.${b64u(signature)}`;
    },
  };
}
