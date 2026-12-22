// The commands sign through the signer adapters. What the kit's own wallet signs is byte for byte what the code before that signed:
// test/sign-goldens.json was written by running that code on these same inputs, with test keys made of one repeated byte.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-sign-through-"));

const { createKeyPairSignerFromBytes, getBase64Encoder, getTransactionDecoder } = await import("@solana/kit");
const { USDC_MINT, buildUsdcTransfer, unsignedUsdcTransferWire } = await import("../src/solana.js");
const { buildSolanaSend } = await import("../src/send/solana.js");
const { signWithAgent } = await import("../src/purchase-solana.js");
const { solanaSigner } = await import("../src/x402-solana.js");

const GOLDEN = JSON.parse(readFileSync(new URL("./sign-goldens.json", import.meta.url), "utf8"));
const SECRET = Uint8Array.from(GOLDEN.address.secret);
const TO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BLOCKHASH = { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 1000n };
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const tx = (wire) => getTransactionDecoder().decode(getBase64Encoder().encode(wire));

test("Solana: a USDC transfer, a send and a purchase payment are the bytes signed before", async () => {
  assert.deepEqual(plain(await buildUsdcTransfer({ secret: SECRET, to: TO, units: 1_500_000n, blockhash: BLOCKHASH })), GOLDEN.usdc);
  assert.deepEqual(plain(await buildSolanaSend({ secret: SECRET, to: TO, asset: { kind: "native" }, units: 5_000n, blockhash: BLOCKHASH })), GOLDEN.sendSol);
  const unsigned = await unsignedUsdcTransferWire({ owner: GOLDEN.address.svm, to: TO, units: 1_500_000n, blockhash: BLOCKHASH });
  assert.equal(unsigned, GOLDEN.unsigned);
  const expect = { chain: "solana", asset: USDC_MINT, maxUnits: 1_500_000n };
  assert.deepEqual(plain(await signWithAgent(tx(unsigned), await createKeyPairSignerFromBytes(SECRET), { expect })), GOLDEN.withAgent);
});

test("Solana: what x402 is handed signs as the key pair signer did", async () => {
  const own = await createKeyPairSignerFromBytes(SECRET);
  const through = await solanaSigner(SECRET, { expect: () => ({ chain: "solana", asset: USDC_MINT, amountUnits: 1_500_000n, recipient: TO }) });
  assert.equal(through.address, own.address);
  const [was] = await own.signTransactions([tx(GOLDEN.unsigned)]);
  const [now] = await through.signTransactions([tx(GOLDEN.unsigned)]);
  assert.deepEqual(Buffer.from(now[own.address]), Buffer.from(was[own.address]));
  assert.deepEqual(Object.keys(now), [own.address]);
});
