// Every place in this kit that signs or sends looks for the owner's stop right before it (src/stop.js). This reads the source: a new
// signing or sending call without a guard next to it fails here, and so does a new file that reaches a private key. What the guards do
// is tested where each kind of spend is tested ("the owner's stop, at every moment of ...").
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The calls that make a signature, or hand something signed to a network. */
const SIGNS = /\b(?:signTransaction|signTransactions|signTypedData|signMessage|signMessages|signTransactionMessageWithSigners|partiallySignTransactionMessageWithSigners|partiallySignTransaction|signAndSendTransactions|signBytes|signAsync|signHash|signAuthorization|edSign|signBase|signSolana)\s*\(|\baccount\.sign\s*\(|\bkey\w*\.sign\s*\(/;
const SENDS = /\b(?:sendRawTransaction|sendRawTransactionSync|sendTransaction|writeContract|deployContract|sendAndConfirmTransactionFactory|sendUserOperation|sendCalls|wrapFetchWithPayment)\s*\(|\.exchange\s*\(/;
const GUARD = /\b(?:assertNotStopped|assertNotStoppedBeforeSending|guard)\s*\(/;
/** How many lines of code above the call the guard may stand, and nothing asynchronous in between may be hidden further up. */
const NEAR = 3;

/** Calls that are guarded somewhere else, by the exact text of the line. */
const ELSEWHERE = {
  "src/referral-names.js": {
    "export async function signBase(message, privateKey) {": "the raw helper; makeSigner is the only caller, and it guards",
    "return privateKeyToAccount(privateKey).signMessage({ message });": "inside signBase",
    "export function signSolana(message, secret) {": "the raw helper; makeSigner is the only caller, and it guards",
    'return b58.decode(edSign(null, Buffer.from(message, "utf8"), solanaPrivateKey(secret)));': "inside signSolana",
  },
  "src/x402.js": {
    "const paidFetch = wrapFetchWithPayment(fetchImpl, client);": "the x402 library signs and sends: its signer is wrapped by stopAware, and onAfterPaymentCreation looks again before it sends (next test)",
  },
};

/** The files that may reach a private key. A new one has to be read for signatures, and added here. */
const KEYS = /\b(?:evmAccount|solanaSecret|evmKey|createKeyPairSignerFromBytes|createKeyPairFromBytes|createKeyPairSignerFromPrivateKeyBytes|privateKeyToAccount|createPrivateKey|mnemonicToAccount)\s*\(/;

const KEY_FILES = [
  "src/base.js",
  "src/bitrefill.js",
  "src/checkout.js",
  "src/cli/sign.js", // the wallet's address only
  "src/perps/setup.js",
  "src/purchase-solana.js",
  "src/referral-names.js",
  "src/send/solana.js",
  "src/solana.js",
  "src/swap/solana.js",
  "src/wallet.js",
  "src/x402-solana.js",
  "src/x402.js",
];

function files(dir) {
  return fs.readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.m?js$/.test(d.name) ? [join(dir, d.name)] : []));
}
const SOURCES = [...files("src"), ...files("bin")].map((f) => ({ file: relative(ROOT, join(ROOT, f)), text: fs.readFileSync(join(ROOT, f), "utf8") }));

/** The lines of code: comments out, empty lines out, the line number kept. */
function code(text) {
  let block = false;
  const lines = [];
  text.split("\n").forEach((raw, i) => {
    let s = raw.trim();
    if (block) {
      if (!s.includes("*/")) return;
      s = s.slice(s.indexOf("*/") + 2).trim();
      block = false;
    }
    if (s.startsWith("/*")) {
      if (!s.includes("*/")) block = true;
      s = s.includes("*/") ? s.slice(s.indexOf("*/") + 2).trim() : "";
    }
    s = s.replace(/(^|\s)\/\/.*$/, "").trim();
    if (s && !s.startsWith("import ")) lines.push({ n: i + 1, s });
  });
  return lines;
}

/** [{ file, line, text, guarded, guards: [line numbers] }] for every signing or sending call in one source. */
function sites(file, text) {
  const lines = code(text);
  return lines.flatMap((l, i) => {
    if (!SIGNS.test(l.s) && !SENDS.test(l.s)) return [];
    if (ELSEWHERE[file]?.[l.s]) return [];
    const near = lines.slice(Math.max(0, i - NEAR), i + 1);
    const guards = near.filter((x) => GUARD.test(x.s)).map((x) => x.n);
    return [{ file, line: l.n, text: l.s, guards, guarded: guards.length > 0 }];
  });
}

test("every signing and sending call in src and bin has the stop's guard right before it", () => {
  const all = SOURCES.flatMap((s) => sites(s.file, s.text));
  const without = all.filter((s) => !s.guarded).map((s) => `${s.file}:${s.line} ${s.text}`);
  assert.deepEqual(without, [], "put `assertNotStopped()` right before the signature, or `assertNotStoppedBeforeSending(...)` right before the send (src/stop.js)");
  // The scan still sees the places it is about: one that finds nothing would pass for ever.
  for (const file of ["src/base.js", "src/solana.js", "src/checkout.js", "src/purchase-solana.js", "src/swap/solana.js", "src/send/solana.js", "src/bitrefill.js", "src/referral-names.js", "src/perps/signer.js", "src/perps/hl.js"]) {
    assert.ok(all.some((s) => s.file === file), `the scan finds no signing or sending call in ${file} any more`);
  }
});

test("take any one of those guards away and the scan says so; a new call without one too", () => {
  for (const { file, text } of SOURCES) {
    for (const site of sites(file, text)) {
      const lines = text.split("\n");
      for (const n of site.guards) lines[n - 1] = lines[n - 1].replace(GUARD, "nothing(");
      assert.ok(sites(file, lines.join("\n")).some((s) => !s.guarded && s.line === site.line), `${file}:${site.line} without its guard`);
    }
  }
  for (const line of ["const sig = await account.signMessage({ message });", "await pub.sendRawTransaction({ serializedTransaction });", "return this.exchange(body);", "const tx = await signTransaction([k], t);", "const s = await signTransactionMessageWithSigners(m);"]) {
    assert.equal(sites("src/new.js", `// assertNotStopped()\n${line}\n`)[0]?.guarded, false, line);
    assert.equal(sites("src/new.js", `assertNotStopped();\n${line}\n`)[0]?.guarded, true, line);
  }
});

test("the lines that are guarded elsewhere are still there, and their guards too", () => {
  const text = (f) => SOURCES.find((s) => s.file === f).text;
  for (const [file, lines] of Object.entries(ELSEWHERE)) {
    const have = new Set(code(text(file)).map((l) => l.s));
    for (const line of Object.keys(lines)) assert.ok(have.has(line), `${file} no longer has: ${line}. Take it out of ELSEWHERE.`);
  }
  // Nobody outside src/referral-names.js signs with the raw helpers.
  for (const s of SOURCES) if (s.file !== "src/referral-names.js") assert.doesNotMatch(s.text, /\bsign(?:Base|Solana)\b/, s.file);
  // x402: every signer that this file gives to the library is wrapped, and the hook that runs before a payment is sent looks again.
  const x402 = code(text("src/x402.js")).map((l) => l.s);
  const schemes = x402.filter((s) => /new (?:Exact\w+Scheme\w*|\w+Scheme)\(/.test(s) && !/stopAware|stoppable/.test(s));
  assert.deepEqual(schemes.filter((s) => /account|signer|\bs\)/.test(s)), [], "a scheme gets a signer that is not wrapped by stopAware");
  const hook = x402.findIndex((s) => s.includes("onAfterPaymentCreation"));
  assert.ok(hook > 0 && x402.slice(hook).some((s) => s.startsWith("assertNotStoppedBeforeSending(")), "the look between the signature and sending");
});

test("the files that reach a private key are known: a new one has to be looked at", () => {
  const found = SOURCES.filter((s) => code(s.text).some((l) => KEYS.test(l.s))).map((s) => s.file).sort();
  assert.deepEqual(found, KEY_FILES);
});

