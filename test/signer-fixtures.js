// The conformance fixtures every signer adapter runs (src/signers/). A later adapter (Coinbase CDP, Privy, WalletConnect) calls
// runSignerConformance with a fake of its own provider and gets the same tests. Not a test file by itself.
//
//   subject.name, subject.family           "evm" or "svm"
//   subject.ops                            which of signTx, sendTx, signTypedData, signMessage the adapter supports
//   subject.faults                         which of the faults below the fake can produce
//   subject.make(fault) -> { adapter, asked() }
//                                          a fresh adapter whose signer behaves as `fault` says (undefined: correctly);
//                                          asked() counts the calls that reached the signer
//   subject.stopped(fn)                    run fn with the kit stopped (stoppedHome below does it for a fake signer)
//   subject.countsKeyLoads                 asked() counts loads of a key, not calls of a signer (the kit's own wallet)
//
// Faults: "wrong-account" signs with another key; "altered" signs something else than asked; "awaiting" answers
// awaiting_approval (ref "req-1"); "unknown" answers dispatch_unknown; "declined" throws the wallet's 4001 rejection;
// "error" throws an error whose text holds key-like strings (SECRET_LIKE).
import assert from "node:assert/strict";
import { createPublicKey, verify as edVerify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBase58Encoder, getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { parseTransaction, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress } from "viem";
import { USDC_MINT, unsignedUsdcTransferWire } from "../src/solana.js";
import { setStop } from "../src/stop.js";

export const CTX = Object.freeze({ requestId: "job-1", intentDigest: "sha256:abc" });
export const SECRET_LIKE = [`0x${"ab".repeat(32)}`, "5".repeat(88)];
export const TO = "0x1111111111111111111111111111111111111111";
const SVM_TO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BLOCKHASH = { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 1000n };
const ALL = ["signTx", "sendTx", "signTypedData", "signMessage"];

export const evmTx = (more = {}) => ({ chainId: 8453, to: TO, value: 5n, data: "0x", nonce: 3, gas: 21000n, maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1000n, ...more });
// Payloads the purpose checks accept (src/signers/purposes.js): a Hyperliquid order action, and a referral-name message.
export const typedData = () => ({
  domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
  types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
  primaryType: "Agent",
  message: { source: "a", connectionId: `0x${"07".repeat(32)}` },
});
export const note = (address, text) => ["Sato Hub referral name", "action: create", `name: ${text}`, `signer: ${address}`, "payout: -", "issued: -"].join("\n");
/** CTX with the purpose that goes with the operation, and what that payload is declared to be. `name`: the referral note's. */
export const ctxFor = (op, family = "evm", name = "hello from the kit") => {
  if (op === "signTypedData") return { ...CTX, purpose: "hyperliquid_action", expect: { network: "Mainnet", connectionId: typedData().message.connectionId } };
  if (op === "signMessage") return { ...CTX, purpose: "referral_name", expect: { action: "create", name, payout: "-" } };
  if (family === "svm") return { ...CTX, purpose: "solana_transfer", expect: { chain: "solana", asset: USDC_MINT, amountUnits: 1_000_000n, recipient: SVM_TO } };
  return { ...CTX, purpose: "evm_transfer", expect: { chain: "base", asset: "native", amountUnits: 5n, recipient: TO } };
};
export const svmTransfer = async (owner, units = 1_000_000n) => new Uint8Array(getBase64Encoder().encode(await unsignedUsdcTransferWire({ owner, to: SVM_TO, units, blockhash: BLOCKHASH })));

export async function payloadFor(family, op, adapter) {
  if (op === "signTypedData") return typedData();
  if (op === "signMessage") {
    const text = note(await adapter.address(), "hello from the kit");
    return family === "evm" ? text : new TextEncoder().encode(text);
  }
  if (family === "evm") return evmTx();
  return { transaction: await svmTransfer(await adapter.address()) };
}

export const ed25519Ok = (owner, message, signature) =>
  edVerify(null, Buffer.from(message), createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(getBase58Encoder().encode(owner))]), format: "der", type: "spki" }), Buffer.from(signature));

/** The signed result really is this account's signature of this payload (checked here, apart from the adapter's own check). */
async function assertSigned(family, op, address, payload, signed) {
  if (family === "svm") {
    if (op === "signMessage") return assert.ok(ed25519Ok(address, payload, signed));
    const tx = getTransactionDecoder().decode(signed);
    assert.deepEqual(Buffer.from(tx.messageBytes), Buffer.from(getTransactionDecoder().decode(payload.transaction).messageBytes));
    return assert.ok(ed25519Ok(address, tx.messageBytes, tx.signatures[address]));
  }
  if (op === "signTx") {
    const parsed = parseTransaction(signed);
    assert.equal(parsed.value, payload.value);
    assert.equal(parsed.to.toLowerCase(), payload.to.toLowerCase());
    return assert.equal(await recoverTransactionAddress({ serializedTransaction: signed }), address);
  }
  const from = op === "signTypedData" ? await recoverTypedDataAddress({ ...payload, signature: signed }) : await recoverMessageAddress({ message: payload, signature: signed });
  assert.equal(from, address);
}

/** Run `fn` in a new home with the stop on; the home before it is put back. `prepare`: what the home needs first (a wallet). */
export async function stoppedHome(fn, prepare = async () => {}) {
  const before = process.env.SATO_AGENT_HOME;
  process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-signer-stop-"));
  try {
    await prepare();
    assert.equal(setStop().recorded, true);
    await fn();
  } finally {
    process.env.SATO_AGENT_HOME = before;
  }
}

export function runSignerConformance(subject) {
  const { name, family, ops, faults, make } = subject;
  const t = (title, fn) => test(`${name}: ${title}`, fn);

  t("says what it can do, with an address and a status", async () => {
    const { adapter } = make();
    assert.equal(adapter.family, family);
    assert.equal(await adapter.status(), "ready");
    assert.equal(typeof (await adapter.address()), "string");
    const can = await adapter.capabilities();
    for (const op of ALL) assert.equal(can[op], ops.includes(op), op);
    assert.ok(can.chains.length && can.chains.every((c) => /^(eip155|solana):/.test(c)));
    assert.ok(["local", "provider", "owner-device", "app"].includes(can.custody));
    assert.ok(["none", "per-tx", "over-policy"].includes(can.approval));
    for (const l of can.limits) assert.ok(["chain", "provider", "kit", "person"].includes(l.enforcedBy) && typeof l.kind === "string");
  });

  for (const op of ops.filter((o) => o !== "sendTx")) {
    t(`${op} returns the signature of what was asked, and leaves the request as it was`, async () => {
      const { adapter } = make();
      const payload = await payloadFor(family, op, adapter);
      const copy = structuredClone(payload);
      const result = await adapter[op](payload, ctxFor(op, family));
      assert.deepEqual(Object.keys(result).sort(), ["payload", "status"], JSON.stringify(result));
      assert.equal(result.status, "signed");
      assert.deepEqual(payload, copy);
      await assertSigned(family, op, await adapter.address(), payload, result.payload);
    });
  }

  if (ops.includes("sendTx")) {
    t("sendTx returns the reference of what was sent", async () => {
      const { adapter, asked } = make();
      const result = await adapter.sendTx(await payloadFor(family, "sendTx", adapter), ctxFor("sendTx", family));
      assert.equal(result.status, "sent", JSON.stringify(result));
      assert.ok(result.ref.length > 20);
      assert.equal(asked(), 1);
    });
  }

  t("a missing capability is refused by name and no signer is asked", async () => {
    const { adapter, asked } = make();
    for (const op of ALL.filter((o) => !ops.includes(o))) {
      const result = await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family));
      assert.equal(result.status, "refused", op);
      assert.equal(result.by, "adapter");
      assert.match(result.reason, /^this wallet cannot /);
    }
    assert.equal(asked(), 0);
  });

  t("a request without requestId and intentDigest is refused and no signer is asked", async () => {
    const { adapter, asked } = make();
    for (const ctx of [undefined, {}, { requestId: "job-1" }, { intentDigest: "x" }]) {
      const result = await adapter[ops[0]](await payloadFor(family, ops[0], adapter), ctx);
      assert.equal(result.status, "refused");
    }
    assert.equal(asked(), 0);
  });

  for (const [fault, what] of [["wrong-account", "a result from another account is rejected"], ["altered", "a signature of something else than asked is rejected"]]) {
    if (!faults.includes(fault)) continue;
    t(what, async () => {
      for (const op of ops.filter((o) => o !== "sendTx")) {
        const { adapter, asked } = make(fault);
        const result = await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family));
        assert.equal(result.status, "refused", `${op} ${JSON.stringify(Object.keys(result))}`);
        assert.equal(result.by, "adapter");
        assert.equal("payload" in result, false);
        assert.ok(asked() <= 1);
      }
    });
  }

  if (faults.includes("awaiting")) {
    t("awaiting_approval is passed through with its reference", async () => {
      for (const op of ops) {
        const { adapter, asked } = make("awaiting");
        assert.deepEqual(await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family)), { status: "awaiting_approval", ref: "req-1" }, op);
        assert.equal(asked(), 1);
      }
    });
  }

  if (faults.includes("unknown")) {
    t("dispatch_unknown is passed through and the signer is asked once, never again", async () => {
      for (const op of ops) {
        const { adapter, asked } = make("unknown");
        assert.equal((await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family))).status, "dispatch_unknown", op);
        assert.equal(asked(), 1);
      }
    });
  }

  if (faults.includes("declined")) {
    t("a rejection in the wallet is a refusal by the person", async () => {
      for (const op of ops) {
        const { adapter } = make("declined");
        const result = await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family));
        assert.equal(result.status, "refused", op);
        assert.equal(result.by, "person");
      }
    });
  }

  if (faults.includes("error")) {
    t("a signer's error text is never repeated; after a send it is dispatch_unknown", async () => {
      for (const op of ops) {
        const { adapter, asked } = make("error");
        const result = await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family));
        assert.equal(result.status, op === "sendTx" ? "dispatch_unknown" : "refused", op);
        for (const secret of SECRET_LIKE) assert.equal(JSON.stringify(result).includes(secret), false);
        assert.equal(asked(), 1);
      }
    });
  }

  t("while the kit is stopped every call is refused by policy and no signer is asked", () =>
    subject.stopped(async () => {
      const { adapter, asked } = make();
      for (const op of ops) {
        const result = await adapter[op](await payloadFor(family, op, adapter), ctxFor(op, family));
        assert.equal(result.status, "refused", `${op} ${result.status}`);
        assert.equal(result.by, "policy", result.reason);
      }
      if (!subject.countsKeyLoads) assert.equal(asked(), 0);
    }));
}
