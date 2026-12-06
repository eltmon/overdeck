// PAN-5491 (PAN-5058 S-B, D-11): HAProxy PROXY protocol v2 header parser.
// Fly's proxy_proto handler prepends this header to each TCP connection so the
// relay learns the original client address. Mode v2 is strict: a connection
// whose first bytes are not this header (a bare TLS ClientHello, say) is
// refused at once.

export const MAX_PROXY_V2_TLV_BYTES = 2_048;

const SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
const HEADER_BYTES = 16;
const IPV4_ADDRESS_BYTES = 12;
const IPV6_ADDRESS_BYTES = 36;
const TCP_OVER_IPV4 = 0x11;
const TCP_OVER_IPV6 = 0x21;

export type ProxyV2Result =
  | { readonly status: 'incomplete' }
  | { readonly status: 'invalid' }
  | { readonly status: 'ok'; readonly consumed: number; readonly command: 'local' }
  | {
      readonly status: 'ok';
      readonly consumed: number;
      readonly command: 'proxy';
      readonly clientIp: string;
      readonly clientPort: number;
    };

const INCOMPLETE: ProxyV2Result = { status: 'incomplete' };
const INVALID: ProxyV2Result = { status: 'invalid' };

function formatIpv6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  // The WHATWG URL parser prints the canonical compressed form (RFC 5952).
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1);
}

export function parseProxyV2(buf: Buffer): ProxyV2Result {
  const signatureBytes = Math.min(SIGNATURE.length, buf.length);
  if (!buf.subarray(0, signatureBytes).equals(SIGNATURE.subarray(0, signatureBytes))) return INVALID;
  if (buf.length < HEADER_BYTES) return INCOMPLETE;

  const versionCommand = buf[12]!;
  if (versionCommand >> 4 !== 2) return INVALID;
  const command = versionCommand & 0x0f;
  if (command !== 0 && command !== 1) return INVALID;

  const len = buf.readUInt16BE(14);
  if (len > IPV6_ADDRESS_BYTES + MAX_PROXY_V2_TLV_BYTES) return INVALID;
  if (buf.length < HEADER_BYTES + len) return INCOMPLETE;
  const consumed = HEADER_BYTES + len;

  if (command === 0) return { status: 'ok', consumed, command: 'local' };

  const family = buf[13]!;
  if (family === TCP_OVER_IPV4) {
    if (len < IPV4_ADDRESS_BYTES) return INVALID;
    const clientIp = `${buf[16]}.${buf[17]}.${buf[18]}.${buf[19]}`;
    return { status: 'ok', consumed, command: 'proxy', clientIp, clientPort: buf.readUInt16BE(24) };
  }
  if (family === TCP_OVER_IPV6) {
    if (len < IPV6_ADDRESS_BYTES) return INVALID;
    const clientIp = formatIpv6(buf.subarray(16, 32));
    return { status: 'ok', consumed, command: 'proxy', clientIp, clientPort: buf.readUInt16BE(48) };
  }
  return INVALID;
}
