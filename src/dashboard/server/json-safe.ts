/**
 * A structural copy with JSON.stringify semantics, without building a string
 * (PAN-6439). Used by EventStore.emitOnly so no undefined-valued key reaches
 * RPC encode (PAN-2225) and no subscriber aliases the caller's objects.
 *
 * Semantics follow JSON.stringify + JSON.parse: undefined, function, symbol
 * (and bigint) properties are dropped; such array items and array holes
 * become null; non-finite numbers become null; toJSON() is called once per
 * value (so a Date becomes its ISO string, and a toJSON that returns its own
 * object does not recurse); boxed primitives unwrap; a cycle throws TypeError.
 */
export function toJsonSafe(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  // Like JSON.stringify: call toJSON once for this value, then copy the result without calling its toJSON again.
  if (value !== null && typeof value === 'object') {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') value = (toJSON as () => unknown).call(value);
  }
  return copyJsonValue(value, seen);
}

function copyJsonValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'object':
      break;
    default:
      return undefined; // undefined, function, symbol, bigint
  }
  if (value instanceof Number || value instanceof String || value instanceof Boolean) {
    return copyJsonValue(value.valueOf(), seen);
  }
  const obj = value as object;
  if (seen.has(obj)) throw new TypeError('Converting circular structure to JSON');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      // Index loop, not map(): a hole becomes null, as in JSON.
      const out = new Array<unknown>(obj.length);
      for (let i = 0; i < obj.length; i++) {
        const copy = toJsonSafe(obj[i], seen);
        out[i] = copy === undefined ? null : copy;
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      const copy = toJsonSafe((obj as Record<string, unknown>)[key], seen);
      if (copy === undefined) continue;
      // JSON.parse creates an own "__proto__" property; plain assignment would set the prototype instead.
      if (key === '__proto__') Object.defineProperty(out, key, { value: copy, enumerable: true, writable: true, configurable: true });
      else out[key] = copy;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}
