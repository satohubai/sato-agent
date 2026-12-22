// `fund` and its QR encoder: known answers, a read-back of the drawn symbol, the link formats, and the sealed address only.
// No network. The read-back uses this repo's own reading order, so it checks masking, interleaving and the byte stream, not a camera.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MASKS, MAX_VERSION, dataCodewords, dataPath, encodeQr, formatBits, qrText, reedSolomon, skeleton, versionBits } from "../src/fund/qr.js";
import { eip681, solanaPay } from "../src/fund/request.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const NO_NETWORK = pathToFileURL(fileURLToPath(new URL("./stubs/no-network.mjs", import.meta.url))).href;

test("Reed-Solomon: the published 1-M example", () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(reedSolomon(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("format information for level M, masks 0 to 7, and version information for 7", () => {
  const published = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
  published.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, "0"), bits, `mask ${mask}`));
  assert.equal(versionBits(7), 0x07c94);
  assert.equal(versionBits(10), 0x0a4d3);
});

test("byte mode codewords for a short string", () => {
  assert.deepEqual(dataCodewords([...Buffer.from("hello")], 1), [0x40, 0x56, 0x86, 0x56, 0xc6, 0xc6, 0xf0, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec]);
});

// Level M block sizes, from the standard's table, written again here so a wrong row in the encoder fails the read-back.
const BLOCKS = [null, [16], [28], [44], [32, 32], [43, 43], [27, 27, 27, 27], [31, 31, 31, 31], [38, 38, 39, 39], [36, 36, 36, 37, 37], [43, 43, 43, 43, 44]];
const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BYTE_CAPACITY = [0, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213];

function readBack({ modules, size, version }) {
  // Format information, the copy beside the top left finder.
  const at = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const format = at.reduce((v, [r, c], i) => v | ((modules[r][c] ? 1 : 0) << i), 0);
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((m) => formatBits(m) === format);
  assert.notEqual(mask, undefined, "the format information is one of level M's");
  const { fixed } = skeleton(version);
  const bits = dataPath(size, fixed).map(([r, c]) => (modules[r][c] !== MASKS[mask](r, c) ? 1 : 0));
  const stream = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) stream.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  const blocks = BLOCKS[version].map(() => []);
  let next = 0;
  for (let i = 0; i < Math.max(...BLOCKS[version]); i++) BLOCKS[version].forEach((n, b) => i < n && blocks[b].push(stream[next++]));
  const ecc = BLOCKS[version].map(() => []);
  for (let i = 0; i < ECC[version]; i++) ecc.forEach((e) => e.push(stream[next++]));
  blocks.forEach((b, i) => assert.deepEqual(ecc[i], reedSolomon(b, ECC[version]), `block ${i}`));
  const data = blocks.flat().flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((s) => (byte >>> s) & 1));
  const take = (from, n) => data.slice(from, from + n).reduce((a, b) => (a << 1) | b, 0);
  assert.equal(take(0, 4), 4, "byte mode");
  const lengthBits = version < 10 ? 8 : 16;
  const length = take(4, lengthBits);
  return Buffer.from(Array.from({ length }, (_, i) => take(4 + lengthBits + i * 8, 8))).toString("utf8");
}

test("every version from 1 to 10 reads back, at its full capacity and with every mask", () => {
  for (let v = 1; v <= MAX_VERSION; v++) {
    const text = "ethereum:0x1234?".repeat(20).slice(0, BYTE_CAPACITY[v]);
    const q = encodeQr(text);
    assert.equal(q.version, v);
    assert.equal(q.size, 17 + 4 * v);
    assert.equal(readBack(q), text, `version ${v}`);
  }
  for (let mask = 0; mask < 8; mask++) assert.equal(readBack(encodeQr("solana:abc", { mask })), "solana:abc", `mask ${mask}`);
  assert.throws(() => encodeQr("x".repeat(214)), /too long/);
});

test("the terminal drawing has a quiet zone, two rows per line, and black on white with colour", () => {
  const { modules, size } = encodeQr("hello");
  const plain = qrText(modules).split("\n");
  assert.equal(plain.length, Math.ceil((size + 8) / 2));
  for (const line of plain) assert.equal([...line].length, size + 8);
  assert.equal(plain[0], "\u2588".repeat(size + 8), "without colour the light quiet zone is drawn");
  const colour = qrText(modules, { colour: true }).split("\n");
  assert.equal(colour[0], `\u001b[30;47m${" ".repeat(size + 8)}\u001b[0m`);
});

test("the link formats: EIP-681 and Solana Pay", () => {
  const address = "0x1111111111111111111111111111111111111111";
  const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  assert.equal(eip681({ address, chainId: 8453, token, units: "25000000" }), `ethereum:${token}@8453/transfer?address=${address}&uint256=25000000`);
  assert.equal(eip681({ address, chainId: 8453, token }), `ethereum:${token}@8453/transfer?address=${address}`);
  assert.equal(eip681({ address, chainId: 8453, units: "1000000000000000" }), `ethereum:${address}@8453?value=1000000000000000`);
  assert.equal(eip681({ address, chainId: 8453 }), `ethereum:${address}@8453`);
  assert.equal(solanaPay({ address: "So1addr", mint: "Mint1", amount: "25" }), "solana:So1addr?amount=25&spl-token=Mint1");
  assert.equal(solanaPay({ address: "So1addr" }), "solana:So1addr");
});

const dir = join(mkdtempSync(join(tmpdir(), "sato-agent-fund-")), "agent");
const cli = (args, home = dir) =>
  spawnSync(process.execPath, ["--import=./test/approval-preload.js", `--import=${NO_NETWORK}`, BIN, ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: home },
  });
const doc = (args) => {
  const r = cli([...args, "--json"]);
  return { status: r.status, ...JSON.parse(r.stdout) };
};

test("fund shows the sealed addresses only, with the registry's token and a network warning", () => {
  assert.equal(cli(["init"]).status, 0);
  const sealed = JSON.parse(readFileSync(join(dir, "integrity.json"), "utf8"));
  const base = doc(["fund", "--amount", "25"]);
  assert.equal(base.status, 0);
  assert.equal(base.chain, "base");
  assert.equal(base.symbol, "USDC");
  assert.equal(base.token_contract, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(base.uri, `ethereum:${base.token_contract}@8453/transfer?address=${base.address}&uint256=25000000`);
  assert.ok(JSON.stringify(sealed).includes(base.address), "the address is the sealed one");
  assert.match(base.warnings[0], /^Send only on Base/);

  const sol = doc(["fund", "--chain", "solana", "--amount", "1.5"]);
  assert.equal(sol.uri, `solana:${sol.address}?amount=1.5&spl-token=${sol.mint}`);
  assert.ok(JSON.stringify(sealed).includes(sol.address));

  const native = doc(["fund", "--asset", "native", "--amount", "0.001"]);
  assert.equal(native.uri, `ethereum:${base.address}@8453?value=1000000000000000`);
  assert.equal(native.token_contract, null);

  const bnb = doc(["fund", "--chain", "bnb", "--amount", "1"]);
  assert.match(bnb.uri, /uint256=1000000000000000000$/);
  assert.match(bnb.warnings.join(" "), /Binance-Peg/);

  const text = cli(["fund"]).stdout;
  assert.ok(text.includes(base.address) && text.includes("\u2588"), "text output holds the address and a QR code");
  assert.ok(!cli(["fund", "--no-qr"]).stdout.includes("\u2588"));
});

test("fund refuses bad input, a folder with no wallet, and a ledger naming another wallet", () => {
  assert.equal(cli(["fund", "--asset", "doge"]).status, 2);
  assert.equal(cli(["fund", "--chain", "nope"]).status, 2);
  assert.equal(cli(["fund", "--amount", "-1"]).status, 2);
  assert.equal(cli(["fund", "--amount", "0.0000001"]).status, 2);
  assert.equal(cli(["send", "--no-qr"]).status, 2, "--no-qr belongs to fund");

  const empty = join(mkdtempSync(join(tmpdir(), "sato-agent-fund-")), "agent");
  const r = cli(["fund"], empty);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no sealed wallet/);

  const ledger = join(dir, "ledger.jsonl");
  const before = readFileSync(ledger, "utf8");
  writeFileSync(ledger, `${before}{"id":"x","kind":"wallet","evm":"0x000000000000000000000000000000000000dEaD"}\n`);
  const bad = cli(["fund"]);
  writeFileSync(ledger, before);
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stdout, /0x[0-9a-fA-F]{40}/);
});
