// The small part of MessagePack that Hyperliquid's L1 action hash needs.
//
// Hyperliquid hashes `msgpack.packb(action)` from Python's msgpack (defaults:
// use_bin_type=True, smallest integer form, str8 allowed). This encoder writes the
// same bytes for the values an action can hold: null, booleans, integers, strings,
// arrays and plain objects (keys in insertion order). Anything else (a float, a
// Uint8Array, a Map, undefined) throws: an action with such a value is never signed.
// test/perps-signer.test.js checks the bytes against the official SDK's.

const enc = new TextEncoder();

export function packb(value) {
  const out = [];
  write(value, out);
  return Uint8Array.from(out);
}

function u(out, n, bytes) {
  for (let i = bytes - 1; i >= 0; i--) out.push(Number((BigInt(n) >> BigInt(8 * i)) & 0xffn));
}

function writeInt(v, out) {
  const n = BigInt(v);
  if (n >= 0n) {
    if (n < 128n) out.push(Number(n));
    else if (n < 0x100n) { out.push(0xcc); u(out, n, 1); }
    else if (n < 0x10000n) { out.push(0xcd); u(out, n, 2); }
    else if (n < 0x100000000n) { out.push(0xce); u(out, n, 4); }
    else if (n < 0x10000000000000000n) { out.push(0xcf); u(out, n, 8); }
    else throw new TypeError("msgpack: integer too large");
    return;
  }
  if (n >= -32n) out.push(Number(n & 0xffn));
  else if (n >= -0x80n) { out.push(0xd0); u(out, n & 0xffn, 1); }
  else if (n >= -0x8000n) { out.push(0xd1); u(out, n & 0xffffn, 2); }
  else if (n >= -0x80000000n) { out.push(0xd2); u(out, n & 0xffffffffn, 4); }
  else if (n >= -0x8000000000000000n) { out.push(0xd3); u(out, n & 0xffffffffffffffffn, 8); }
  else throw new TypeError("msgpack: integer too small");
}

function writeHeader(len, out, fix, fixMax, c8, c16, c32) {
  if (len <= fixMax) out.push(fix | len);
  else if (c8 !== null && len < 0x100) { out.push(c8); u(out, len, 1); }
  else if (len < 0x10000) { out.push(c16); u(out, len, 2); }
  else if (len < 0x100000000) { out.push(c32); u(out, len, 4); }
  else throw new TypeError("msgpack: too long");
}

function write(v, out) {
  if (v === null) return void out.push(0xc0);
  if (v === false) return void out.push(0xc2);
  if (v === true) return void out.push(0xc3);
  if (typeof v === "bigint") return writeInt(v, out);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new TypeError(`msgpack: ${v} is not a safe integer (floats are never signed)`);
    return writeInt(v, out);
  }
  if (typeof v === "string") {
    const b = enc.encode(v);
    writeHeader(b.length, out, 0xa0, 31, 0xd9, 0xda, 0xdb);
    for (const x of b) out.push(x);
    return;
  }
  if (Array.isArray(v)) {
    writeHeader(v.length, out, 0x90, 15, null, 0xdc, 0xdd);
    for (const x of v) write(x, out);
    return;
  }
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const keys = Object.keys(v);
    writeHeader(keys.length, out, 0x80, 15, null, 0xde, 0xdf);
    for (const k of keys) {
      if (v[k] === undefined) throw new TypeError(`msgpack: ${k} is undefined`);
      write(k, out);
      write(v[k], out);
    }
    return;
  }
  throw new TypeError(`msgpack: cannot encode ${typeof v}`);
}
