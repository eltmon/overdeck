/** Ambient types for `sodium-universal`, which ships none. Only the surface `box.ts` drives (PAN-5022 D-13). */
declare module 'sodium-universal' {
  interface SodiumBox {
    readonly crypto_box_NONCEBYTES: number;
    readonly crypto_box_MACBYTES: number;
    readonly crypto_box_PUBLICKEYBYTES: number;
    readonly crypto_box_SECRETKEYBYTES: number;
    crypto_box_easy(c: Uint8Array, m: Uint8Array, n: Uint8Array, pk: Uint8Array, sk: Uint8Array): void;
    crypto_box_open_easy(m: Uint8Array, c: Uint8Array, n: Uint8Array, pk: Uint8Array, sk: Uint8Array): boolean;
    randombytes_buf(buf: Uint8Array): void;
  }

  const sodium: SodiumBox;
  export default sodium;
}
