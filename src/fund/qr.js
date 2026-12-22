// A small QR Code encoder (ISO/IEC 18004), for one purpose: a payment link on the screen. Byte mode, error correction M,
// versions 1 to 10 (up to 213 bytes). Returns the modules as rows of booleans, true = dark.

// Per version (index 1..10) at level M: error correction codewords per block, and each block's data codewords.
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [null, [16], [28], [44], [32, 32], [43, 43], [27, 27, 27, 27], [31, 31, 31, 31], [38, 38, 39, 39], [36, 36, 36, 37, 37], [43, 43, 43, 43, 44]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
export const MAX_VERSION = 10;

// GF(256) with x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** Reed-Solomon error correction codewords for one block. */
export function reedSolomon(data, count) {
  let gen = [1];
  for (let i = 0; i < count; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((c, j) => {
      next[j] ^= c;
      next[j + 1] ^= mul(c, EXP[i]);
    });
    gen = next;
  }
  const rem = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < count; i++) rem[i] ^= mul(gen[i + 1], factor);
  }
  return rem;
}

/** The remainder of a BCH code, as used by the format (5 bits) and version (6 bits) information. */
function bch(value, generator, degree) {
  let rem = value;
  for (let i = 0; i < degree; i++) rem = (rem << 1) ^ ((rem >>> (degree - 1)) & 1 ? generator : 0);
  return (value << degree) | (rem & ((1 << degree) - 1));
}
/** 15 bits: level M is 00, then the mask. */
export const formatBits = (mask) => bch(mask, 0x537, 10) ^ 0x5412;
/** 18 bits, for version 7 and up. */
export const versionBits = (version) => bch(version, 0x1f25, 12);

const capacity = (v) => BLOCKS[v].reduce((a, b) => a + b, 0) - (v < 10 ? 2 : 3); // the mode and length header

/** The data codewords of `bytes` at `version`: mode 0100, the length, the bytes, a terminator, then the pad bytes. */
export function dataCodewords(bytes, version) {
  const total = BLOCKS[version].reduce((a, b) => a + b, 0);
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < total; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Blocks interleaved as the symbol holds them: data column by column, then error correction column by column. */
function codewords(data, version) {
  let at = 0;
  const blocks = BLOCKS[version].map((n) => data.slice(at, (at += n)));
  const ecc = blocks.map((b) => reedSolomon(b, ECC_PER_BLOCK[version]));
  const out = [];
  for (let i = 0; i < Math.max(...BLOCKS[version]); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ECC_PER_BLOCK[version]; i++) for (const e of ecc) out.push(e[i]);
  return out;
}

export const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The fixed patterns of a version. `fixed` marks the modules data may not use. */
export function skeleton(version) {
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => {
    grid[r][c] = dark;
    fixed[r][c] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cr, cc] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = cr + dr;
        const c = cc + dc;
        const d = Math.max(Math.abs(dr), Math.abs(dc));
        if (r >= 0 && r < size && c >= 0 && c < size) set(r, c, d !== 2 && d !== 4);
      }
    }
  }
  const at = ALIGN[version];
  const last = at.length - 1;
  at.forEach((r, i) => at.forEach((c, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }));
  drawFormat(set, size, 0); // reserves the places; written again with the chosen mask
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(b, a, dark);
      set(a, b, dark);
    }
  }
  return { size, grid, fixed, set };
}

function drawFormat(set, size, mask) {
  const bits = formatBits(mask);
  const dark = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(i, 8, dark(i));
  set(7, 8, dark(6));
  set(8, 8, dark(7));
  set(8, 7, dark(8));
  for (let i = 9; i < 15; i++) set(8, 14 - i, dark(i));
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, dark(i));
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, dark(i));
  set(size - 8, 8, true);
}

/** The data modules in reading order: two columns at a time from the right, up then down, skipping the timing column. */
export function dataPath(size, fixed) {
  const path = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const r = ((right + 1) & 2) === 0 ? size - 1 - i : i;
        if (!fixed[r][c]) path.push([r, c]);
      }
    }
  }
  return path;
}

/** The four penalty rules, which only decide which of the eight masks is used. */
export function penalty(grid) {
  const size = grid.length;
  let score = 0;
  const lines = [...grid, ...grid.map((_, c) => grid.map((row) => row[c]))];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    const s = line.map((v) => (v ? "1" : "0")).join("");
    for (let i = 0; i + 11 <= size; i++) {
      const part = s.slice(i, i + 11);
      if (part === "10111010000" || part === "00001011101") score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark++;
      if (r + 1 < size && c + 1 < size && grid[r][c] === grid[r][c + 1] && grid[r][c] === grid[r + 1][c] && grid[r][c] === grid[r + 1][c + 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
}

/** `{ version, mask, size, modules }` for a string (as UTF-8 bytes). Throws when it does not fit version 10. */
export function encodeQr(text, { mask = null } = {}) {
  const bytes = [...Buffer.from(String(text), "utf8")];
  let version = 1;
  while (version <= MAX_VERSION && bytes.length > capacity(version)) version++;
  if (version > MAX_VERSION) throw new Error(`too long for a QR code here (${bytes.length} bytes; the most is ${capacity(MAX_VERSION)})`);
  const stream = codewords(dataCodewords(bytes, version), version);
  const base = skeleton(version);
  const path = dataPath(base.size, base.fixed);
  const masked = (m) => {
    const grid = base.grid.map((row) => [...row]);
    path.forEach(([r, c], i) => {
      const bit = i < stream.length * 8 ? (stream[i >>> 3] >>> (7 - (i & 7))) & 1 : 0; // the few left over are 0
      grid[r][c] = (bit === 1) !== MASKS[m](r, c);
    });
    drawFormat((r, c, dark) => (grid[r][c] = dark), base.size, m);
    return grid;
  };
  const candidates = (mask === null ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask]).map((m) => {
    const modules = masked(m);
    return { mask: m, modules, score: penalty(modules) };
  });
  const best = candidates.reduce((a, b) => (b.score < a.score ? b : a));
  return { version, mask: best.mask, size: base.size, modules: best.modules };
}

/**
 * Half-block characters, two module rows per line, with a 4-module light border. `colour`: black on white is set for each line,
 * which reads the same on any terminal theme. Without colour the light modules are drawn, for a terminal with a dark background.
 */
export function qrText(modules, { colour = false, quiet = 4 } = {}) {
  const size = modules.length + quiet * 2;
  const dark = (r, c) => Boolean(modules[r - quiet]?.[c - quiet]);
  const lines = [];
  for (let r = 0; r < size; r += 2) {
    let line = "";
    for (let c = 0; c < size; c++) {
      let top = dark(r, c);
      let bottom = dark(r + 1, c);
      if (!colour) {
        top = !top;
        bottom = !bottom;
      }
      line += top && bottom ? "\u2588" : top ? "\u2580" : bottom ? "\u2584" : " ";
    }
    lines.push(colour ? `\u001b[30;47m${line}\u001b[0m` : line);
  }
  return lines.join("\n");
}
