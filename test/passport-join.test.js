// `sato-agent join` and `sato-agent passport ...`, offline.
//
//   - GOLDEN PARITY with the Sato Hub app's frozen join contract (private): the same bytes, the same message hashes, the same signatures from the
//     fixed test keys (test/fixtures/passport-join-vectors.json, copied from the contract's own tests there);
//   - the request bodies, checked by a local "Sato Hub" that rebuilds each message from the body with its own copy of the layout and verifies
//     every signature (viem for EVM, ed25519 for Solana), so the real CLI is spawned against it;
//   - the claim code: shown once, only its digest sent, never written anywhere;
//   - the refusals, the approval binding and the --again rule.
// Nothing here reaches a chain or the real Sato Hub.

import { privateKeyToAccount } from "viem/accounts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify as edVerify } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519";
import { verifyMessage } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { codeAsked, freshHome } from "./helpers.js";

const home = freshHome();
const pj = await import("../src/passport-join.js");
const names = await import("../src/referral-names.js");
const settings = await import("../src/settings.js");
const { entries } = await import("../src/ledger.js");
const { PlainError } = await import("../src/errors.js");
const { initWallet } = await import("../src/wallet.js");
const { savedPassport } = await import("../src/passport.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const ROOT = (f) => fileURLToPath(new URL(`../${f}`, import.meta.url));
const V = JSON.parse(readFileSync(ROOT("test/fixtures/passport-join-vectors.json"), "utf8"));
const BANNED = /\b(safe|secure|trusted|verified|audited|guarantee[sd]?)\b/i;
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// The fixed TEST keys of the app's golden vectors (never used anywhere real).
const KEYS = { evmKey: V.keys.evm_private_key, solanaSecret: Uint8Array.from(Buffer.from(V.keys.solana_seed_hex, "hex")) };
const evmSigner = names.makeSigner("base", KEYS);
const solSigner = names.makeSigner("solana", KEYS);
const EVM = { chain: "evm", address: evmSigner.address };
const SOL = { chain: "solana", address: solSigner.address };
const declared = (action) => ({ purpose: action === "join" ? "passport_join" : "passport_action", expect: { action } });
// The same signers as the kit builds them for a command: { chain, address, sign }.
const [EVM_SIGNER, SOL_SIGNER] = pj.joinSigners({ keys: KEYS });
const wallet = (x) => (x === "EVM" ? EVM : x === "SOL" ? SOL : x);
const inputOf = (i) => ({ ...i, wallet: wallet(i.wallet), wallets: i.wallets.map(wallet), ...(i.primary ? { primary: wallet(i.primary) } : {}) });

// ---------------------------------------------------------------- golden parity with the app's frozen contract

test("golden parity: every action's message hashes to the app's vector, and the fixed test keys sign what the app expects (EVM for all eight, Solana for join)", async () => {
  assert.deepEqual(Object.keys(V.inputs).sort(), [...pj.PASSPORT_ACTIONS].sort(), "every action has a vector");
  for (const [action, raw] of Object.entries(V.inputs)) {
    const m = pj.passportMessage(inputOf(raw));
    assert.equal(sha(m), V.golden[action].sha256, `${action}: the message bytes differ from the app's. A new format is a new version, never an edit`);
    // The kit's signer signs only the actions the kit itself asks for; the others are checked for byte parity with viem.
    const signed = action === "join" || pj.SINGLE_WALLET_ACTIONS.includes(action) ? evmSigner.sign(m, declared(action)) : privateKeyToAccount(KEYS.evmKey).signMessage({ message: m });
    assert.equal(await signed, V.golden[action].evm_signature, `${action}: EVM signature`);
  }
  // The app's Solana vector signs a message whose `wallet:` line is the EVM one, which the kit's signer refuses (each wallet signs its
  // own line in a real join), so this vector is checked for byte parity with noble's ed25519 over the same bytes.
  const solanaBytes = Buffer.from(pj.passportMessage(inputOf(V.inputs.join)), "utf8");
  assert.equal(getBase58Decoder().decode(ed25519.sign(solanaBytes, KEYS.solanaSecret)), V.solana_join_signature, "the Solana golden join signature");
});

test("the join message is byte for byte the app's golden text, every line present", () => {
  const claim = "ab".repeat(32);
  const m = pj.passportMessage({ action: "join", passport_id: null, wallet: SOL, wallets: [SOL, EVM], issued_at: V.issued_at, primary: EVM, name: "Trading Bot", via: "kit", claim_sha256: claim });
  assert.equal(
    m,
    [
      "satohub.ai asks you to sign a Sato Passport action.",
      "",
      `Creates a public Sato Passport for evm:${EVM.address}, solana:${SOL.address}. Any wallet on it can manage it. It moves no funds.`,
      "",
      "domain: satohub.ai",
      "version: 1",
      "action: join",
      "passport: -",
      `wallet: solana:${SOL.address}`,
      `wallets: evm:${EVM.address},solana:${SOL.address}`,
      `primary: evm:${EVM.address}`,
      "name: Trading Bot",
      "via: kit",
      `claim: ${claim}`,
      "patch: -",
      "issued_at: 2026-10-21T18:00:00.000Z",
    ].join("\n"),
  );
  assert.equal(pj.PASSPORT_MESSAGE_TITLE, "satohub.ai asks you to sign a Sato Passport action.");
  assert.ok(!m.endsWith("\n"), "no trailing newline");
  // The wallet set is sorted by label whatever order it is given; an absent field is "-".
  const same = pj.passportMessage({ action: "join", passport_id: null, wallet: SOL, wallets: [EVM, SOL], issued_at: V.issued_at, primary: EVM, name: "Trading Bot", via: "kit", claim_sha256: claim });
  assert.equal(same, m);
  const bare = pj.passportMessage({ action: "join", passport_id: null, wallet: EVM, wallets: [EVM], issued_at: V.issued_at, primary: null, name: null, via: "kit", claim_sha256: null });
  assert.match(bare, /\nprimary: -\nname: -\nvia: kit\nclaim: -\npatch: -\n/);
});

test("each action states what it does; every statement says it moves no funds and none judges the agent", () => {
  for (const a of pj.PASSPORT_ACTIONS) {
    const s = pj.actionStatement(a, V.passport_id, [EVM]);
    assert.match(s, /It moves no funds\.$/, a);
    assert.doesNotMatch(s, BANNED, a);
  }
  assert.notEqual(pj.actionStatement("add_wallet", V.passport_id, [EVM]), pj.actionStatement("prove_wallet", V.passport_id, [EVM]));
  assert.throws(() => pj.actionStatement("sell_everything", null, [EVM]), /unknown passport action/);
  assert.match(pj.actionStatement("join", null, [EVM]), /^Creates a public Sato Passport for evm:0x/);
  assert.match(pj.actionStatement("issue_claim", V.passport_id, [EVM]), /earlier unused codes stop working/);
});

test("wallets: an EVM address is lower-cased, a Solana address kept exactly, the zero address and anything else refused", () => {
  assert.deepEqual(pj.normalizeWallet(EVM.address.toUpperCase().replace("0X", "0x")), EVM);
  assert.deepEqual(pj.normalizeWallet(SOL.address), SOL);
  for (const bad of ["0x0000000000000000000000000000000000000000", "0x1234", "sunny-otter", "", null, undefined, 7, "11111"]) assert.equal(pj.normalizeWallet(bad), null, JSON.stringify(bad));
});

// ---------------------------------------------------------------- the claim code

test("claim codes: SATO-XXXX-XXXX-XXXX from 31 lookalike-free characters, rejection sampling, and the app's own byte stream gives the app's code", () => {
  assert.equal(pj.CLAIM_ALPHABET, "ABCDEFGHJKMNPQRSTUVWXYZ23456789");
  assert.equal(pj.CLAIM_ALPHABET.length, 31);
  assert.doesNotMatch(pj.CLAIM_ALPHABET, /[01IOL]/);
  let i = 0;
  const code = pj.generateClaimCode((n) => Uint8Array.from({ length: n }, () => (i++ * 37) % 256));
  assert.equal(code, "SATO-AGPV-39FD-KSY6", "the same byte stream the app's tests use: same code (checked against the app's generator)");
  assert.match(code, pj.CLAIM_CODE_RE);
  // Rejection sampling: a byte of 248 or more is skipped, never folded into the alphabet (that would favour the first 8 characters).
  const high = [255, 250, 248];
  let calls = 0;
  const skipped = pj.generateClaimCode((n) => (calls++ === 0 ? Uint8Array.from({ length: n }, (_, k) => high[k % 3]) : Uint8Array.from({ length: n }, () => 0)));
  assert.equal(skipped, "SATO-AAAA-AAAA-AAAA", "the first 16 bytes were all rejected; the next 12 accepted bytes are 0 = A");
  assert.ok(calls >= 2);
  // 247 is the last byte kept: 247 % 31 = 30 -> "9".
  assert.equal(pj.generateClaimCode((n) => Uint8Array.from({ length: n }, () => 247)), "SATO-9999-9999-9999");
  for (let k = 0; k < 200; k++) assert.match(pj.generateClaimCode(), pj.CLAIM_CODE_RE);
  assert.equal(pj.CLAIM_TTL_DAYS, 7);
});

test("claim codes come from the operating system's random source and never from Math.random", () => {
  const real = Math.random;
  Math.random = () => {
    throw new Error("Math.random must never make a claim code");
  };
  try {
    const a = pj.generateClaimCode();
    const b = pj.generateClaimCode();
    assert.match(a, pj.CLAIM_CODE_RE);
    assert.notEqual(a, b);
  } finally {
    Math.random = real;
  }
  // A source that cannot give bytes stops the code; there is no weaker fallback.
  assert.throws(() => pj.generateClaimCode(() => {
    throw new Error("no random source");
  }), /no random source/);
  const src = readFileSync(ROOT("src/passport-join.js"), "utf8");
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), /Math\.random/, "the module never reaches for Math.random");
});

test("the claim link is <origin>/agents/claim#code=<CODE>: the code exactly as made, only in the fragment, never in the path or a query string; anything that is not a code is refused", () => {
  const code = "SATO-AGPV-39FD-KSY6";
  assert.equal(pj.CLAIM_LINK_PATH, "/agents/claim");
  assert.equal(pj.claimLink(code, "https://satohub.ai"), "https://satohub.ai/agents/claim#code=SATO-AGPV-39FD-KSY6");
  // The origin is the one the join is posted to; a path or a trailing slash on it is dropped.
  assert.equal(pj.claimLink(code, "https://hub.test/"), "https://hub.test/agents/claim#code=SATO-AGPV-39FD-KSY6");
  assert.equal(pj.claimLink(code, "http://127.0.0.1:4321/api/mcp"), "http://127.0.0.1:4321/agents/claim#code=SATO-AGPV-39FD-KSY6");
  for (let i = 0; i < 50; i++) {
    const c = pj.generateClaimCode();
    const link = pj.claimLink(c, "https://satohub.ai");
    const u = new URL(link);
    assert.equal(u.origin, "https://satohub.ai");
    assert.equal(u.pathname, "/agents/claim");
    assert.equal(u.search, "");
    assert.equal(u.hash, `#code=${c}`, "no encoding changed the code");
    assert.ok(link.indexOf(c) > link.indexOf("#"), "the code only after #");
    assert.equal(link.split(c).length - 1, 1);
  }
  for (const bad of ["", "sato-agpv-39fd-ksy6", "SATO-AGPV-39FD-KSY", "SATO-AGPV-39FD-KSY6&x=1", "SATO-AGPV-39FD-KSY0", null, 7]) {
    assert.throws(() => pj.claimLink(bad, "https://satohub.ai"), PlainError, String(bad));
  }
});

test("the claim digest is sha256('sato-passport-claim:v1:' + code) in lower-case hex, and differs from the code", () => {
  const code = "SATO-AGPV-39FD-KSY6";
  const d = pj.claimCodeDigest(code);
  assert.match(d, /^[0-9a-f]{64}$/);
  assert.equal(d, sha(`sato-passport-claim:v1:${code}`));
  assert.equal(d, "056780a28d69137ba95555a006d4b836f10654f326c348ad2b374093f81b9ddd", "the app's claimCodeDigest of the same code");
  assert.notEqual(pj.claimCodeDigest("SATO-AGPV-39FD-KSY7"), d);
});

// ---------------------------------------------------------------- the display name (the app's cases)

test("names: 3-80 characters, plain spaces only, no invisible or control characters, at least 3 letters or digits, never rewritten", () => {
  for (const ok of ["Trading Bot", "Agent #7", "日本語エージェント", "x".repeat(80)]) assert.equal(pj.nameProblem(ok), null, ok);
  for (const bad of [
    "\u200b\u200b\u200b",
    "Bot\u202eevil",
    "Bot\u0085x",
    "🤖🤖🤖",
    "  spaced",
    "double  space",
    "ab",
    "Bot\u2028x",
    "Bot\ud800x",
    "Trading Bot",
    "Trading　Bot",
    "Tab\there",
    " Trading Bot",
    "Trading Bot ",
    "x".repeat(81),
    "",
    7,
    null,
    undefined,
  ]) {
    assert.notEqual(pj.nameProblem(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- the requests

const b58 = getBase58Encoder();
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const chainOf = (a) => (/^0x/.test(a) ? "evm" : "solana");
const label = (a) => `${chainOf(a)}:${a}`;

/** The join message rebuilt from a request BODY, with this file's own copy of the contract's layout (not the kit's function). */
function joinMessageFor(p, address) {
  const labels = p.wallets.map((w) => label(w.address)).sort();
  return [
    "satohub.ai asks you to sign a Sato Passport action.",
    "",
    `Creates a public Sato Passport for ${labels.join(", ")}. Any wallet on it can manage it. It moves no funds.`,
    "",
    "domain: satohub.ai",
    "version: 1",
    "action: join",
    "passport: -",
    `wallet: ${label(address)}`,
    `wallets: ${labels.join(",")}`,
    `primary: ${p.primary ? label(p.primary) : "-"}`,
    `name: ${p.name ?? "-"}`,
    `via: ${p.via ?? "-"}`,
    `claim: ${p.claim_sha256 ?? "-"}`,
    "patch: -",
    `issued_at: ${p.issued_at}`,
  ].join("\n");
}

/** A single-wallet action's message (issue_claim, prove_wallet, keep_wallet, cancel_claim, read_pending) rebuilt from a request body. */
function actionMessageFor(p) {
  const w = label(p.wallet.address);
  // keep_wallet's `wallets:` line is the KEPT wallet (the body's `keep`, else the signer); every other action's is the signer.
  const kept = p.action === "keep_wallet" && p.keep ? label(p.keep) : w;
  const statements = {
    issue_claim: `Issues a new owner claim code for Sato Passport ${p.passport_id}; earlier unused codes stop working. It moves no funds.`,
    prove_wallet: `Confirms ${w} belongs to Sato Passport ${p.passport_id}, publicly. Any wallet on it can then manage it. It moves no funds.`,
    keep_wallet: `Keeps ${kept} on Sato Passport ${p.passport_id} and cancels a pending removal of it. It moves no funds.`,
    cancel_claim: `Cancels the new owner claim code of Sato Passport ${p.passport_id} that is waiting to start working. It moves no funds.`,
    read_pending: `Reads what is waiting to take effect on Sato Passport ${p.passport_id}, for ${w}. Nothing changes. It moves no funds.`,
  };
  const statement = statements[p.action];
  return [
    "satohub.ai asks you to sign a Sato Passport action.",
    "",
    statement,
    "",
    "domain: satohub.ai",
    "version: 1",
    `action: ${p.action}`,
    `passport: ${p.passport_id}`,
    `wallet: ${w}`,
    `wallets: ${kept}`,
    "primary: -",
    "name: -",
    "via: -",
    `claim: ${p.claim_sha256 ?? "-"}`,
    "patch: -",
    `issued_at: ${p.issued_at}`,
  ].join("\n");
}

async function signatureOk(address, signature, message) {
  if (/^0x/.test(address)) return verifyMessage({ address, message, signature }).catch(() => false);
  const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(b58.encode(address))]), format: "der", type: "spki" });
  return edVerify(null, Buffer.from(message, "utf8"), key, Buffer.from(b58.encode(signature)));
}

test("joinSigners: the EVM key first (the primary), the Solana key second unless --no-solana; a wallet with no Solana key joins with its EVM key alone", () => {
  const both = pj.joinSigners({ keys: KEYS });
  assert.deepEqual(both.map((s) => [s.chain, s.address]), [["evm", EVM.address], ["solana", SOL.address]]);
  assert.deepEqual(pj.joinSigners({ keys: KEYS, noSolana: true }).map((s) => s.chain), ["evm"]);
  const evmOnly = pj.joinSigners({ keys: { evmKey: KEYS.evmKey } });
  // makeSigner("solana") is only reached when a Solana key is known: the fresh wallet below has none in `keys` and none in its file.
  assert.ok(evmOnly.length >= 1);
  for (const s of both) assert.equal(typeof s.sign, "function");
  assert.ok(!JSON.stringify(both).includes(V.keys.evm_private_key.slice(2)), "a signer never carries a key as data");
});

test("the join body: wallets (address, signature), primary, issued_at, name only when given, via, the claim digest; each wallet signed its own message; the code and the keys are in no field", async () => {
  const claimCode = "SATO-AGPV-39FD-KSY6";
  const issuedAt = V.issued_at;
  for (const name of [null, "Grok Trader", "日本語エージェント"]) {
    for (const via of ["kit", "sato-bot"]) {
      const built = await pj.buildJoinRequest({ name, via, signers: pj.joinSigners({ keys: KEYS }), claimCode, issuedAt });
      const body = built.body;
      assert.deepEqual(Object.keys(body).sort(), name === null ? ["claim_sha256", "issued_at", "primary", "via", "wallets"] : ["claim_sha256", "issued_at", "name", "primary", "via", "wallets"]);
      assert.equal(body.primary, EVM.address);
      assert.equal(body.via, via);
      assert.equal(body.issued_at, issuedAt);
      assert.equal(body.claim_sha256, pj.claimCodeDigest(claimCode));
      assert.deepEqual(body.wallets.map((w) => w.address), [EVM.address, SOL.address]);
      for (const w of body.wallets) {
        assert.deepEqual(Object.keys(w).sort(), ["address", "signature"]);
        assert.ok(await signatureOk(w.address, w.signature, joinMessageFor(body, w.address)), `${w.address}: signs the message the contract defines`);
      }
      const text = JSON.stringify(body);
      assert.ok(!text.includes(claimCode), "the claim code is never in the body");
      assert.ok(!text.includes(V.keys.evm_private_key.slice(2)) && !text.includes(V.keys.solana_seed_hex), "no key in the body");
      // Re-dressing a leaked body breaks the signatures: another name or another via is not what was signed.
      assert.equal(await signatureOk(body.wallets[0].address, body.wallets[0].signature, joinMessageFor({ ...body, name: "Coinbase Official Agent" }, body.wallets[0].address)), false);
      assert.equal(await signatureOk(body.wallets[0].address, body.wallets[0].signature, joinMessageFor({ ...body, via: "mcp" }, body.wallets[0].address)), false);
    }
  }
  const evmOnly = await pj.buildJoinRequest({ via: "kit", signers: pj.joinSigners({ keys: KEYS, noSolana: true }), claimCode, issuedAt });
  assert.deepEqual(evmOnly.body.wallets.map((w) => w.address), [EVM.address]);
  assert.ok(await signatureOk(EVM.address, evmOnly.body.wallets[0].signature, joinMessageFor(evmOnly.body, EVM.address)), "a one-wallet join signs a one-wallet set");
  await assert.rejects(pj.buildJoinRequest({ via: "kit", signers: [pj.joinSigners({ keys: KEYS })[1]], claimCode, issuedAt }), /needs this agent's EVM wallet as its primary/);
});

test("issue_claim and prove_wallet bodies: one wallet signs its own message, the claim digest only for issue_claim", async () => {
  const digest = pj.claimCodeDigest("SATO-AGPV-39FD-KSY6");
  for (const signer of pj.joinSigners({ keys: KEYS })) {
    const ic = await pj.buildActionRequest({ action: "issue_claim", passportId: V.passport_id, signer, claimSha256: digest, issuedAt: V.issued_at });
    assert.deepEqual(Object.keys(ic).sort(), ["action", "claim_sha256", "issued_at", "passport_id", "wallet"]);
    assert.equal(ic.action, "issue_claim");
    assert.ok(await signatureOk(ic.wallet.address, ic.wallet.signature, actionMessageFor(ic)));
    const pw = await pj.buildActionRequest({ action: "prove_wallet", passportId: V.passport_id, signer, issuedAt: V.issued_at });
    assert.deepEqual(Object.keys(pw).sort(), ["action", "issued_at", "passport_id", "wallet"]);
    assert.ok(await signatureOk(pw.wallet.address, pw.wallet.signature, actionMessageFor(pw)));
    // A prove_wallet signature is not an issue_claim signature.
    assert.equal(await signatureOk(pw.wallet.address, pw.wallet.signature, actionMessageFor({ ...pw, action: "issue_claim", claim_sha256: digest })), false);
  }
  await assert.rejects(pj.buildActionRequest({ action: "remove_wallet", passportId: V.passport_id, signer: evmSigner, issuedAt: V.issued_at }), /only issue_claim, prove_wallet, keep_wallet, cancel_claim, read_pending here, not "remove_wallet"/);
  for (const a of ["join", "add_wallet", "set_primary", "update_profile", "unlink_owner", "sell_everything"]) await assert.rejects(pj.buildActionRequest({ action: a, passportId: V.passport_id, signer: evmSigner, issuedAt: V.issued_at }), /the kit signs only/, a);
});

test("D20 actions: golden vectors for keep_wallet, cancel_claim and read_pending are in the fixture, the eight released statements are unchanged, and the action list only grew at the end", () => {
  assert.deepEqual([...pj.PASSPORT_ACTIONS], ["join", "add_wallet", "prove_wallet", "remove_wallet", "set_primary", "update_profile", "issue_claim", "unlink_owner", "keep_wallet", "cancel_claim", "read_pending"]);
  for (const a of ["keep_wallet", "cancel_claim", "read_pending"]) {
    assert.ok(V.inputs[a] && V.golden[a], `${a} has an input and a golden`);
    assert.match(V.golden[a].sha256, /^[0-9a-f]{64}$/);
  }
  // The statements, byte for byte (copied from the app's contract).
  assert.equal(pj.actionStatement("keep_wallet", V.passport_id, [EVM]), `Keeps evm:${EVM.address} on Sato Passport ${V.passport_id} and cancels a pending removal of it. It moves no funds.`);
  assert.equal(pj.actionStatement("cancel_claim", V.passport_id, [EVM]), `Cancels the new owner claim code of Sato Passport ${V.passport_id} that is waiting to start working. It moves no funds.`);
  assert.equal(pj.actionStatement("read_pending", V.passport_id, [EVM]), `Reads what is waiting to take effect on Sato Passport ${V.passport_id}, for evm:${EVM.address}. Nothing changes. It moves no funds.`);
  // The eight released ones: the exact strings the released kit signs.
  assert.equal(pj.actionStatement("remove_wallet", V.passport_id, [SOL]), `Removes solana:${SOL.address} from Sato Passport ${V.passport_id}. It moves no funds.`);
  assert.equal(pj.actionStatement("set_primary", V.passport_id, [EVM]), `Makes evm:${EVM.address} the primary wallet of Sato Passport ${V.passport_id}. It moves no funds.`);
  assert.equal(pj.actionStatement("issue_claim", V.passport_id, [EVM]), `Issues a new owner claim code for Sato Passport ${V.passport_id}; earlier unused codes stop working. It moves no funds.`);
  assert.equal(pj.actionStatement("unlink_owner", V.passport_id, [EVM]), `Unlinks the owner account from Sato Passport ${V.passport_id}. It moves no funds.`);
});

test("keep_wallet / cancel_claim / read_pending bodies: the signer signs its own message; `keep` is in the body only when it is another wallet; the golden bytes are what is signed", async () => {
  const issuedAt = V.issued_at;
  // The golden vector itself: keep omitted = the signer is the kept wallet.
  for (const action of ["keep_wallet", "cancel_claim", "read_pending"]) {
    const body = await pj.buildActionRequest({ action, passportId: V.passport_id, signer: EVM_SIGNER, issuedAt });
    assert.deepEqual(Object.keys(body).sort(), ["action", "issued_at", "passport_id", "wallet"], action);
    assert.equal(body.wallet.signature, V.golden[action].evm_signature, `${action}: the body carries the golden signature`);
    assert.equal(sha(actionMessageFor(body)), V.golden[action].sha256, `${action}: this file's own copy of the layout gives the golden hash`);
  }
  // keep: the signer itself, given explicitly, is still omitted (same bytes as the default).
  const self = await pj.buildActionRequest({ action: "keep_wallet", passportId: V.passport_id, signer: EVM_SIGNER, keep: EVM, issuedAt });
  assert.equal("keep" in self, false);
  assert.equal(self.wallet.signature, V.golden.keep_wallet.evm_signature);
  // keep: another wallet is named in the body AND in the signed message; the signature is a different one and does not verify for the default.
  for (const other of [SOL, { chain: "evm", address: `0x${"ab".repeat(20)}` }]) {
    const body = await pj.buildActionRequest({ action: "keep_wallet", passportId: V.passport_id, signer: EVM_SIGNER, keep: other, issuedAt });
    assert.deepEqual(Object.keys(body).sort(), ["action", "issued_at", "keep", "passport_id", "wallet"]);
    assert.equal(body.keep, other.address);
    assert.ok(await signatureOk(body.wallet.address, body.wallet.signature, actionMessageFor(body)));
    assert.equal(await signatureOk(body.wallet.address, body.wallet.signature, actionMessageFor({ ...body, keep: undefined })), false, "a signature for another kept wallet is not one for the signer");
    assert.equal(await signatureOk(body.wallet.address, body.wallet.signature, actionMessageFor({ ...body, keep: EVM.address })), false);
  }
  // The Solana key signs these too; a read_pending signature is not a keep_wallet or cancel_claim one.
  const solRead = await pj.buildActionRequest({ action: "read_pending", passportId: V.passport_id, signer: SOL_SIGNER, issuedAt });
  assert.ok(await signatureOk(solRead.wallet.address, solRead.wallet.signature, actionMessageFor(solRead)));
  assert.equal(await signatureOk(solRead.wallet.address, solRead.wallet.signature, actionMessageFor({ ...solRead, action: "cancel_claim" })), false);
  // None of the three carries a claim digest.
  assert.equal(JSON.stringify([self, solRead]).includes("claim_sha256"), false);
});

test("--wallet for keep: an EVM or Solana address (a label is accepted), canonical form; anything else is refused with a plain sentence", () => {
  assert.equal(pj.parseKeepWallet(undefined), null);
  assert.deepEqual(pj.parseKeepWallet(EVM.address.toUpperCase().replace("0X", "0x")), EVM);
  assert.deepEqual(pj.parseKeepWallet(`evm:${EVM.address}`), EVM);
  assert.deepEqual(pj.parseKeepWallet(` ${SOL.address} `), SOL);
  assert.deepEqual(pj.parseKeepWallet(`solana:${SOL.address}`), SOL);
  for (const bad of ["", "0x1234", "sunny-otter", "0x0000000000000000000000000000000000000000", "bnb:0xabc"]) assert.throws(() => pj.parseKeepWallet(bad), /--wallet must be the EVM or Solana address of the wallet to keep/, JSON.stringify(bad));
});

// ---------------------------------------------------------------- the flow, in process (Sato Hub is a stub fetch)

const ID = "sato:agt:exmpexmpexmp";
const ID2 = "sato:agt:pqrstuvwxy23";
const ORIGIN = "https://hub.test";

/** A stub fetch: records every call and answers with `answer(call)`. */
function hubFetch(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, init, body: init?.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const a = typeof answer === "function" ? await answer(call) : answer;
    return { status: a.status, headers: { get: (k) => a.headers?.[k.toLowerCase()] ?? null }, text: async () => (typeof a.json === "string" ? a.json : JSON.stringify(a.json)) };
  };
  return { calls, fetchImpl };
}

/** The answer a good join gets: the passport, every wallet proven, the claim recorded. */
const joined = (call, extra = {}) => ({
  status: 201,
  json: {
    passport_id: ID,
    slug: "sunny-otter-agent",
    name: call.body.name ?? "sunny-otter-agent",
    lookup_url: "https://satohub.ai/passport/exmpexmpexmp",
    profile_url: "https://satohub.ai/passport/exmpexmpexmp/profile",
    wallets: call.body.wallets.map((w) => ({ chain: chainOf(w.address), address: w.address, proven: true, primary: w.address === call.body.primary })),
    claim: { expires_at: "2026-10-28T18:00:00.000Z" },
    next: ["Your passport is public now.", "Give the claim code you generated to the agent's owner: signed in on satohub.ai, they enter it once to link the passport to their account."],
    ...extra,
  },
});

/** A fresh agent home. */
function fresh() {
  const dir = freshHome();
  initWallet();
  return dir;
}

/** Every file under `dir`, as text, so a test can search for something that must be nowhere. */
function everything(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ path: p, text: readFileSync(p, "utf8") });
    }
  };
  walk(dir);
  return out;
}

const owner = (log = []) => async (intent, card) => {
  log.push({ intent, card });
};

test("join: the owner's approval comes first (nothing posted, signed or saved without it), then one POST, then the id is saved; the claim code is returned once and is nowhere on disk", async () => {
  const dir = fresh();
  const order = [];
  const hub = hubFetch((call) => (order.push("post"), joined(call)));
  const asked = [];
  const r = await pj.joinPassport(
    { name: "Grok Trader", via: "sato-bot" },
    { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at), authorize: async (intent, card) => (order.push("authorize"), asked.push({ intent, card })) },
  );
  assert.deepEqual(order, ["authorize", "post"], "approval before anything is sent");
  assert.equal(hub.calls.length, 1);
  const call = hub.calls[0];
  assert.equal(call.url, "https://hub.test/api/passport/join");
  assert.equal(call.init.method, "POST");
  assert.match(call.init.headers["user-agent"], /^sato-agent\/\d/, "the kit's own user agent, as every other call it makes");
  assert.equal(call.init.headers["content-type"], "application/json");
  assert.ok(call.init.signal, "a timeout is set");
  assert.equal(call.body.issued_at, V.issued_at);
  // What the owner was shown and what the approval binds.
  assert.deepEqual(asked[0].intent, { cmd: "join", name: "Grok Trader", via: "sato-bot", primary: `evm:${EVM.address}`, wallets: [`evm:${EVM.address}`, `solana:${SOL.address}`], again: false, replaces: null, host: "hub.test" });
  assert.ok(asked[0].card.some((l) => /PUBLIC/.test(l)) && asked[0].card.some((l) => l.includes(EVM.address)) && asked[0].card.some((l) => /Nothing has been signed or sent/.test(l)));
  for (const l of asked[0].card) assert.doesNotMatch(l, BANNED, l);
  // The result.
  assert.equal(r.passport_id, ID);
  assert.equal(r.lookup_url, "https://satohub.ai/passport/exmpexmpexmp");
  assert.equal(r.profile_url, "https://satohub.ai/passport/exmpexmpexmp/profile");
  assert.match(r.claim_code, pj.CLAIM_CODE_RE);
  assert.equal(call.body.claim_sha256, pj.claimCodeDigest(r.claim_code), "Sato Hub got the digest of the code the owner is given");
  assert.equal(r.claim_url, `https://hub.test/agents/claim#code=${r.claim_code}`, "the link is on the origin the join went to; the code only after #");
  assert.ok(!JSON.stringify(call.body).includes(r.claim_url) && !call.url.includes(r.claim_code), "the link never goes to Sato Hub");
  assert.equal(r.claim_expires_at, "2026-10-28T18:00:00.000Z");
  // Saved: the passport field (what `register` links to) is the joined id, plus the slug and profile url.
  const saved = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(saved.passport, ID);
  assert.equal(savedPassport(), ID);
  assert.equal(saved.passport_join.passport_id, ID);
  assert.equal(saved.passport_join.slug, "sunny-otter-agent");
  assert.equal(saved.passport_join.profile_url, "https://satohub.ai/passport/exmpexmpexmp/profile");
  assert.equal(saved.passport_join.via, "sato-bot");
  assert.equal(saved.passport_join.name, "Grok Trader");
  assert.equal(statSync(join(dir, "settings.json")).mode & 0o777, 0o600);
  // The ledger holds public facts: never the code, never its digest.
  const rows = entries().filter((e) => e.kind === "passport");
  assert.equal(rows.length, 1);
  assert.deepEqual({ status: rows[0].status, passport: rows[0].passport, via: rows[0].via, wallets: rows[0].wallets }, { status: "joined", passport: ID, via: "sato-bot", wallets: 2 });
  for (const f of everything(dir)) {
    assert.ok(!f.text.includes(r.claim_code), `${f.path} holds the claim code`);
    assert.ok(!f.text.includes(pj.CLAIM_LINK_PATH), `${f.path} holds the claim link`);
    assert.ok(!f.text.includes(pj.claimCodeDigest(r.claim_code)), `${f.path} holds the claim digest`);
  }
  // What `join` prints: the code on its own line, then the link, then who to send it to; the code only twice (its line and after `#`).
  const printed = pj.joinLines(r).join("\n");
  assert.match(printed, new RegExp(`Claim code \\(shown once; this computer does not keep it\\): ${r.claim_code}\\nClaim link \\(one click for the owner; shown once\\): https://hub\\.test/agents/claim#code=${r.claim_code}\\n`));
  assert.ok(printed.includes(pj.CLAIM_INSTRUCTION) && printed.includes(pj.CLAIM_LINK_WARNING));
  assert.equal(printed.split(r.claim_code).length - 1, 2);
  assert.equal(printed.split(pj.CLAIM_LINK_PATH).length - 1, 1, "the link is printed once");
  assert.ok(entries().some((e) => e.kind === "settings" && e.status === "passport_set" && e.to === ID));
});

test("the owner's stop, at every moment of join (two wallets), prove, issue-claim, keep and pending; cancel-claim goes on", async () => {
  const { sweep, stoppedThenResumed, unstop } = await import("./stop-helpers.js");
  const { setStop } = await import("../src/stop.js");
  const act = (json) => async (run) => {
    fresh();
    const hub = hubFetch((call) => (json ? { status: 200, json: { ok: true, passport_id: ID, ...json } } : joined(call)));
    const sent = () => hub.calls.length;
    return { run: () => run({ keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner() }), signed: sent, sent };
  };
  const join = () => act(null)((deps) => pj.joinPassport({ name: "Trading Bot" }, deps));
  const { list, runs } = await sweep(join);
  // One look before each wallet's signature, one before the request leaves.
  assert.deepEqual(list, ["refused 0/0", "refused 0/0", "pending 0/0", "ok 1/1"]);
  assert.equal(savedPassport(), ID);
  assert.match(runs[2].err.message, /was not sent/);
  await stoppedThenResumed(join);
  const one = {
    prove: () => act({})((deps) => pj.proveWallet({ passport: ID }, deps)),
    "issue-claim": () => act({ claim: { expires_at: "2026-10-28T18:00:00.000Z" } })((deps) => pj.issueClaim({ passport: ID }, deps)),
    keep: () => act({})((deps) => pj.keepWallet({ passport: ID }, deps)),
    pending: () => act({})((deps) => pj.readPending({ passport: ID }, deps)),
  };
  for (const [name, world] of Object.entries(one)) {
    assert.deepEqual((await sweep(world)).list, ["refused 0/0", "pending 0/0", "ok 1/1"], name);
    await stoppedThenResumed(world);
  }
  // Cancelling a waiting claim code is one of the kit's own "lowering" actions: it goes out while the kit is stopped.
  const cancel = await act({})((deps) => pj.cancelClaim({ passport: ID }, deps));
  setStop();
  await cancel.run();
  assert.equal(cancel.sent(), 1);
  unstop();
  fresh();
});

test("join: an owner who says no (authorize throws) stops it before anything is posted or saved", async () => {
  const dir = fresh();
  const hub = hubFetch((call) => joined(call));
  await assert.rejects(pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: async () => { throw new Error("needs approval"); } }), /needs approval/);
  assert.equal(hub.calls.length, 0);
  assert.equal(existsSync(join(dir, "settings.json")), false);
  assert.equal(entries().filter((e) => e.kind === "passport").length, 0);
  // With no approval hook at all, nothing is signed either.
  await assert.rejects(pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN }), (e) => e instanceof PlainError && /needs the owner's approval; nothing was signed/.test(e.message));
  assert.equal(hub.calls.length, 0);
});

test("join: a bad --name or --via is refused before the approval is asked for", async () => {
  fresh();
  const hub = hubFetch((call) => joined(call));
  const asked = [];
  for (const [opts, re] of [
    [{ name: "ab" }, /--name: name must be 3–80 characters/],
    [{ name: " padded" }, /--name: name has leading, trailing or repeated spaces/],
    [{ name: "Bot\u202e" }, /--name: name contains a control, invisible or line-break character/],
    [{ via: "form" }, /--via must be one of kit or sato-bot/],
    [{ via: "api" }, /--via must be one of kit or sato-bot/],
    [{ via: "carrier-pigeon" }, /--via must be one of kit or sato-bot/],
  ]) {
    await assert.rejects(pj.joinPassport(opts, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner(asked) }), (e) => e instanceof PlainError && re.test(e.message), JSON.stringify(opts));
  }
  assert.equal(asked.length, 0, "no approval was asked for");
  assert.equal(hub.calls.length, 0);
});

test("join: --no-solana lists the EVM wallet alone; the approval says so", async () => {
  fresh();
  const hub = hubFetch((call) => joined(call));
  const asked = [];
  const r = await pj.joinPassport({ noSolana: true }, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner(asked) });
  assert.deepEqual(asked[0].intent.wallets, [`evm:${EVM.address}`]);
  assert.deepEqual(hub.calls[0].body.wallets.map((w) => w.address), [EVM.address]);
  assert.deepEqual(r.wallets, [EVM]);
});

test("already joined: a bot that has a passport id saved refuses to join again, before any approval or request; --again joins and replaces the saved id (the old one is named, not touched)", async () => {
  const dir = fresh();
  const hub = hubFetch((call) => joined(call));
  await pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner() });
  assert.equal(hub.calls.length, 1);
  const asked = [];
  await assert.rejects(
    pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner(asked) }),
    (e) => e instanceof PlainError && e.message.includes(`already has a Sato Passport saved: ${ID} (https://satohub.ai/passport/exmpexmpexmp)`) && /join --again/.test(e.message) && /passport issue-claim/.test(e.message) && !BANNED.test(e.message),
  );
  assert.equal(asked.length, 0, "refused before the approval");
  assert.equal(hub.calls.length, 1, "no second request");
  // --again: the new id replaces the saved one, the approval names what it replaces, the old id is only named in the result.
  const again = hubFetch((call) => joined(call, { passport_id: ID2, slug: "other-agent" }));
  const asked2 = [];
  const r = await pj.joinPassport({ again: true }, { keys: KEYS, fetchImpl: again.fetchImpl, origin: ORIGIN, authorize: owner(asked2) });
  assert.equal(asked2[0].intent.again, true);
  assert.equal(asked2[0].intent.replaces, ID);
  assert.equal(r.passport_id, ID2);
  assert.equal(r.replaced, ID);
  assert.equal(savedPassport(), ID2);
  assert.equal(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).passport_join.passport_id, ID2);
  assert.ok(entries().some((e) => e.kind === "passport" && e.status === "joined" && e.replaced === ID));
  // A passport id that came from `register --passport` (never joined here) counts as saved too: join refuses the same way.
  const dir2 = fresh();
  writeFileSync(join(dir2, "settings.json"), JSON.stringify({ schema: "sato-agent.settings/v1", passport: ID, passport_set_at: "2026-10-20T00:00:00.000Z" }) + "\n", { mode: 0o600 });
  const h2 = hubFetch((call) => joined(call));
  await assert.rejects(pj.joinPassport({}, { keys: KEYS, fetchImpl: h2.fetchImpl, origin: ORIGIN, authorize: owner() }), /already has a Sato Passport saved/);
  assert.equal(h2.calls.length, 0);
});

test("a saved passport is never stamped onto another agent: join --again replaces the id but a --again registration still never takes it", async () => {
  fresh();
  const { resolveForRegister } = await import("../src/passport.js");
  const hub = hubFetch((call) => joined(call));
  await pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner() });
  const r = resolveForRegister(undefined, { kind: "another", why: "again" });
  assert.equal(r.passport, null, "another agent from the same wallet gets no saved passport");
  assert.equal(r.skippedSaved, ID);
});

test("the answer is checked before anything is saved: an id that is not a passport id, or wallets this join did not list as proven, save nothing", async () => {
  const dir = fresh();
  const owner1 = { keys: KEYS, origin: ORIGIN, authorize: owner() };
  const refuse = async (answer, re) => {
    await assert.rejects(pj.joinPassport({}, { ...owner1, fetchImpl: hubFetch(answer).fetchImpl }), (e) => e instanceof PlainError && re.test(e.message));
    assert.equal(existsSync(join(dir, "settings.json")), false, "nothing saved");
    assert.equal(entries().filter((e) => e.kind === "passport").length, 0);
  };
  await refuse((call) => joined(call, { passport_id: "sato:agt:ABCDEFGHJKMN" }), /answer was not understood/);
  await refuse({ status: 200, json: "not json" }, /answer was not understood/);
  await refuse((call) => joined(call, { wallets: [] }), /did not list this agent's wallet as proven/);
  await refuse((call) => joined(call, { wallets: call.body.wallets.map((w) => ({ address: w.address, proven: false })) }), /did not list this agent's wallet as proven/);
  await refuse((call) => joined(call, { wallets: [{ address: "0x" + "9".repeat(40), proven: true }] }), /did not list this agent's wallet as proven/);
});

test("a join Sato Hub answers without a claim object prints no claim code (it would not work); issue-claim makes one", async () => {
  fresh();
  const r = await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call, { claim: null })).fetchImpl });
  assert.equal(r.claim_code, null);
  assert.equal(r.claim_url, null, "no link either");
  const text = pj.joinLines(r).join("\n");
  assert.doesNotMatch(text, /SATO-[A-Z0-9]{4}-/);
  assert.doesNotMatch(text, /Claim link|agents\/claim/);
  assert.match(text, /did not record a claim code for this join. `sato-agent passport issue-claim` makes one/);
  assert.equal(savedPassport(), ID, "the join itself stands");
});

test("a profile url that is not a plain https link is dropped, not saved or shown; the page url is always the kit's own", async () => {
  const dir = fresh();
  for (const bad of ["javascript:alert(1)", "http://evil.test/x", "https://x.test/a b", "https://x.test/\u202e", 7, null]) {
    fresh();
    const r = await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call, { profile_url: bad, lookup_url: "https://evil.test/phish" })).fetchImpl });
    assert.equal(r.profile_url, null, String(bad));
    assert.equal(r.lookup_url, "https://satohub.ai/passport/exmpexmpexmp", "never taken from the answer");
  }
  void dir;
});

// ---------------------------------------------------------------- Sato Hub refuses

test("every refusal code gets one plain sentence, Sato Hub's own words and next steps, and 'Nothing was saved.'; the clock hint comes with stale", async () => {
  const dir = fresh();
  const hub = (status, json, headers) => hubFetch({ status, json, headers }).fetchImpl;
  const run = (fetchImpl) => pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl });
  const codes = {
    bad_request: /could not read the request/,
    bad_wallet: /was not an EVM or Solana address/,
    bad_signature_shape: /signature was not in the expected form/,
    duplicate_wallet_in_request: /listed twice/,
    too_many_wallets: /at most 4 EVM and 4 Solana wallets/,
    no_wallet: /listed no wallet/,
    bad_primary: /primary wallet was not accepted/,
    stale: /clock may be off by more than about two minutes/,
    bad_passport: /passport id was not accepted/,
    bad_name: /3 to 80 characters, with plain spaces only/,
    bad_via: /did not accept how this join says it came/,
    bad_claim: /claim code's digest was not accepted/,
    bad_patch: /profile change was not accepted/,
  };
  for (const [code, re] of Object.entries(codes)) {
    await assert.rejects(run(hub(400, { ok: false, code, error: `server words for ${code}`, next: ["Try this first.", "Then this."] })), (e) => {
      assert.ok(e instanceof PlainError);
      assert.match(e.message, new RegExp(`^Sato Hub did not accept this \\(${code}\\): `));
      assert.match(e.message, re);
      assert.match(e.message, new RegExp(`Sato Hub says: server words for ${code}`));
      assert.match(e.message, /Next:\n {2}- Try this first\.\n {2}- Then this\.\nNothing was saved\.$/);
      assert.doesNotMatch(e.message, BANNED);
      return true;
    }, code);
  }
  // The code can sit in `error` (a plain token) with the sentence in `message`.
  await assert.rejects(run(hub(400, { error: "bad_name", message: "That name is taken." })), /\(bad_name\):.*\nSato Hub says: That name is taken\.\nNothing was saved\./s);
  assert.equal(existsSync(join(dir, "settings.json")), false, "nothing saved by any refusal");
  assert.equal(entries().filter((e) => e.kind === "passport").length, 0);
});

const LEGACY_NOTE = "sato:agt:exmpexmpexmp (registered before joins existed) lists evm:0x1111111111111111111111111111111111111111 without having proved it. A listed wallet is a claim, not a proof, so it did not stop this join; sato:agt:exmpexmpexmp stays unproven.";
const LEGACY_NEXT = "prove_wallet for sato:agt:exmpexmpexmp, signed by evm:0x1111111111111111111111111111111111111111, is how a passport registered before joins existed is proven. It works only while the wallet is on no other passport, so it is not available for sato:agt:exmpexmpexmp while this passport holds the wallet.";

test("a wallet merely listed on a passport from before joins existed never blocks a join: the join stands, Sato Hub's note is returned and printed once, and the kit does not suggest proving it on the old passport", async () => {
  const dir = fresh();
  const legacy = [{ wallet: "evm:0x1111111111111111111111111111111111111111", passport_id: "sato:agt:exmpexmpexmp" }, { wallet: "evm:nope", passport_id: "sato:agt:ABC" }, "junk"];
  const r = await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call, { passport_id: ID2, note: LEGACY_NOTE, legacy_declared: legacy, next: [...joined(call).json.next, LEGACY_NEXT] })).fetchImpl });
  assert.equal(r.passport_id, ID2);
  assert.equal(savedPassport(), ID2, "saved as any join");
  assert.equal(r.note, LEGACY_NOTE);
  assert.deepEqual(r.legacy_declared, [legacy[0]], "a malformed entry is dropped");
  assert.ok(r.claim_code, "the claim code is still shown");
  const text = pj.joinLines(r).join("\n");
  assert.equal(text.split("Note from Sato Hub:").length - 1, 1, "the note is printed once");
  assert.ok(text.includes(`Note from Sato Hub: ${LEGACY_NOTE}`));
  assert.doesNotMatch(text, /prove_wallet|passport prove/, "no suggestion to prove the wallet on the legacy passport: the server refuses it while this passport holds the wallet");
  assert.match(text, /Next \(from Sato Hub\):\n {2}- Your passport is public now\./, "the other next steps are kept");
  assert.equal(r.next.length, 2);
  // Without the advisory there is no note line and nothing is dropped.
  fresh();
  const plain = await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
  assert.equal(plain.note, null);
  assert.deepEqual(plain.legacy_declared, []);
  assert.doesNotMatch(pj.joinLines(plain).join("\n"), /Note from Sato Hub/);
  void dir;
});

test("the retired 'declared on a legacy passport' refusal is gone: no code or sentence with 'legacy' or 'declared' is treated specially, and the kit never points at `passport prove` from a refusal", async () => {
  fresh();
  const run = (status, json) => pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status, json }).fetchImpl });
  for (const code of ["wallet_declared_legacy", "declared_on_legacy_passport", "legacy_passport"]) {
    assert.equal(pj.explainRefusal(code, 409), null, code);
    await assert.rejects(run(409, { code, error: "Server words.", passport_id: ID }), (e) => {
      assert.match(e.message, new RegExp(`^Sato Hub did not accept this \\(${code}\\): Server words\\.\\nNothing was saved\\.$`));
      assert.doesNotMatch(e.message, /passport prove|before joins existed/);
      return true;
    }, code);
  }
  assert.equal(pj.isLegacyRefusal, undefined, "the helper is gone");
  assert.equal(existsSync(join(process.env.SATO_AGENT_HOME, "settings.json")), false);
});

test("the join limits (HTTP 429): ip_quota says when this address may try again, in minutes rounded up; daily_cap says tomorrow; neither is retried or saved", async () => {
  const dir = fresh();
  const refused = async (json, headers) => {
    const hub = hubFetch({ status: 429, json, headers });
    let message;
    await assert.rejects(pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hub.fetchImpl }), (e) => ((message = e.message), e instanceof PlainError));
    assert.equal(hub.calls.length, 1, "one request, never a loop");
    assert.match(message, /Nothing was saved\.$/);
    assert.doesNotMatch(message, /Try again in \d+ seconds/, "no seconds hint: the sentence already says when");
    assert.doesNotMatch(message, BANNED);
    return message;
  };
  const said = "This address has made as many new passports as one address may make in an hour. Try again later.";
  const first = (m) => m.split("\n")[0];
  const ask = (n) => `Sato Hub's join limit for this address is reached; try again in about ${n}`;
  // N from retry_after_seconds in the body, rounded up to whole minutes.
  const m1 = await refused({ code: "ip_quota", error: said, retry_after_seconds: 1260, next: ["Try again in 21 minute(s), or join from another address. Joining stays free."] }, { "retry-after": "1260" });
  assert.equal(first(m1), `Sato Hub did not accept this (ip_quota): ${ask("21 minutes.")}`);
  assert.match(m1, new RegExp(`Sato Hub says: ${said.replace(/\./g, "\\.")}`));
  assert.match(m1, /Next:\n {2}- Try again in 21 minute\(s\), or join from another address\. Joining stays free\.\nNothing was saved\.$/);
  // Rounded up: a second over a minute is two, one second is one minute (singular), a whole number of minutes is itself.
  assert.match(first(await refused({ code: "ip_quota", error: said, retry_after_seconds: 61 })), new RegExp(`${ask("2 minutes.")}$`));
  assert.match(first(await refused({ code: "ip_quota", error: said, retry_after_seconds: 1 })), new RegExp(`${ask("1 minute.")}$`));
  assert.match(first(await refused({ code: "ip_quota", error: said, retry_after_seconds: 600 })), new RegExp(`${ask("10 minutes.")}$`));
  // From the Retry-After header when the body has no number; the body wins when both are there.
  assert.match(first(await refused({ code: "ip_quota", error: said }, { "retry-after": "301" })), new RegExp(`${ask("6 minutes.")}$`));
  assert.match(first(await refused({ code: "ip_quota", error: said, retry_after_seconds: 120 }, { "retry-after": "3000" })), new RegExp(`${ask("2 minutes.")}$`));
  // Clamped to the hour; nothing readable names the whole hour (the longest it can be).
  assert.match(first(await refused({ code: "ip_quota", error: said, retry_after_seconds: 99999 })), new RegExp(`${ask("60 minutes.")}$`));
  assert.match(first(await refused({ code: "ip_quota", error: said }, { "retry-after": "3600" })), new RegExp(`${ask("60 minutes.")}$`));
  for (const bad of [{ retry_after_seconds: 0 }, { retry_after_seconds: -5 }, { retry_after_seconds: "soon" }, { retry_after_seconds: 1.5 }, {}]) {
    assert.match(first(await refused({ code: "ip_quota", error: said, ...bad })), new RegExp(`${ask("60 minutes.")}$`), JSON.stringify(bad));
  }
  // The name this quota had before it went hourly is still understood: with a wait it reads the same; with none it was the daily one.
  assert.match(first(await refused({ code: "ip_daily_quota", error: said, retry_after_seconds: 1800 })), new RegExp(`\\(ip_daily_quota\\): ${ask("30 minutes.")}$`));
  assert.equal(first(await refused({ code: "ip_daily_quota", error: said })), "Sato Hub did not accept this (ip_daily_quota): Sato Hub's join limit for today is reached; try again tomorrow.");
  // The global daily cap keeps "tomorrow", whatever hint comes with it.
  const cap = await refused({ code: "daily_cap", error: "Sato Hub has reached its limit of new passports for the day. Try again tomorrow.", retry_after_seconds: 3600, next: ["Try again tomorrow. Joining stays free."] }, { "retry-after": "3600" });
  assert.equal(first(cap), "Sato Hub did not accept this (daily_cap): Sato Hub's join limit for today is reached; try again tomorrow.");
  assert.match(cap, /Next:\n {2}- Try again tomorrow\. Joining stays free\./);
  assert.equal(pj.JOIN_LIMIT_SENTENCE, "Sato Hub's join limit for today is reached; try again tomorrow.");
  assert.equal(pj.ipQuotaSentence(1260), "Sato Hub's join limit for this address is reached; try again in about 21 minutes.");
  assert.equal(pj.retryAfterSeconds({ retry_after_seconds: 7200 }, null), 3600);
  assert.equal(pj.retryAfterSeconds({}, "90"), 90);
  assert.equal(pj.retryAfterSeconds({}, null), null);
  // The per-minute and per-hour budgets are a different 429 and keep their own words and their Retry-After line.
  await assert.rejects(pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 429, json: { code: "rate_limited", error: "Too many." }, headers: { "retry-after": "60" } }).fetchImpl }), /limiting requests from here right now.*Try again in 60 seconds or more\./s);
  assert.equal(existsSync(join(dir, "settings.json")), false);
});

test("the handler's other codes get plain words: primary_exists, name_taken, replay, claim_taken; wallet_taken names the passport and how to get a new claim code", async () => {
  fresh();
  const run = (status, json) => pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status, json }).fetchImpl });
  await assert.rejects(run(409, { code: "primary_exists", error: "This passport already has a different primary wallet." }), /Sato Hub did not accept this \(primary_exists\): This passport already has a different primary wallet\.\nNothing was saved\.$/);
  await assert.rejects(run(409, { code: "name_taken", error: "A passport already uses that name. Pick another." }), /\(name_taken\): A passport already uses that name\. Pick another with --name\./);
  await assert.rejects(run(409, { code: "replay", error: "x y" }), /\(replay\): That signed message was already used\. Run the command again: it signs a fresh one\./);
  await assert.rejects(run(409, { code: "claim_taken", error: "x y" }), /\(claim_taken\): That claim code is already in use\. Run the command again: it makes a new one\./);
  await assert.rejects(run(409, { code: "wallet_taken", error: "One of those wallets is already on a passport.", passport_id: ID, next: [`One wallet belongs to one passport; this one is on ${ID}.`] }), (e) => {
    assert.match(e.message, new RegExp(`That passport is ${ID} \\(https://satohub\\.ai/passport/exmpexmpexmp\\)\\. If it is this bot's own, \`sato-agent passport issue-claim --passport ${ID}\` makes a new claim code for its owner\\.`));
    return true;
  });
  // A passport id that is not one is not put into a command.
  await assert.rejects(run(409, { code: "wallet_taken", passport_id: "sato:agt:x; rm -rf" }), (e) => !/rm -rf|That passport is/.test(e.message));
  assert.equal(savedPassport(), null, "never saved from a refusal");
});

test("other refusals: a wallet already on a passport, a rate limit (with Retry-After), a server error, an unknown code, and no answer at all", async () => {
  const dir = fresh();
  const run = (answer) => pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: typeof answer === "function" ? answer : hubFetch(answer).fetchImpl });
  await assert.rejects(run({ status: 409, json: { code: "wallet_taken" } }), /already on a Sato Passport \(one wallet is one passport\)/);
  await assert.rejects(run({ status: 429, json: { code: "rate_limited" }, headers: { "retry-after": "60" } }), /limiting requests from here right now.*Try again in 60 seconds or more\./s);
  await assert.rejects(run({ status: 503, json: "<html>down</html>" }), /Sato Hub did not accept this \(HTTP 503\): Sato Hub had a problem on its side/);
  await assert.rejects(run({ status: 400, json: { code: "something_new", message: "A new rule.\u202e\u0007" } }), (e) => /\(something_new\): A new rule\.$/m.test(e.message.replace(/\u0000/g, "")) && !/[\u202e\u0007]/.test(e.message));
  await assert.rejects(run({ status: 402, json: {} }), /Sato Hub did not accept this \(HTTP 402\): Sato Hub answered HTTP 402\./);
  // No answer / a timeout: said plainly, with what to do, since the request may have reached Sato Hub.
  await assert.rejects(run(async () => { throw new TypeError("fetch failed"); }), (e) => e instanceof PlainError && /Couldn't reach Sato Hub, or its answer did not arrive, so nothing was saved here\./.test(e.message) && /passport issue-claim --passport <id>/.test(e.message));
  assert.equal(existsSync(join(dir, "settings.json")), false);
  // A server's text is cleaned: one line of plain text, no control or bidi characters.
  await assert.rejects(run({ status: 400, json: { code: "bad_name", message: "line one\nline two\u202e\u0000end" } }), (e) => !/[\u202e\u0000]/.test(e.message) && /Sato Hub says: line one line two end/.test(e.message));
});

// ---------------------------------------------------------------- issue-claim, prove, status

test("issue-claim: the owner's approval first, then one signed issue_claim to /api/passport/action; the new code is returned once and is nowhere on disk", async () => {
  const dir = fresh();
  await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
  const order = [];
  const hub = hubFetch((call) => (order.push("post"), { status: 200, json: { ok: true, action: "issue_claim", passport_id: ID, claim_expires_at: "2026-10-28T19:00:00.000Z", cancelled: { removals: 0 } } }));
  const asked = [];
  const r = await pj.issueClaim({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at), authorize: async (intent, card) => (order.push("authorize"), asked.push({ intent, card })) });
  assert.deepEqual(order, ["authorize", "post"]);
  assert.deepEqual(asked[0].intent, { cmd: "passport issue-claim", passport: ID, wallet: `evm:${EVM.address}`, host: "hub.test" });
  assert.ok(asked[0].card.some((l) => /earlier unused codes stop working/.test(l)));
  const call = hub.calls[0];
  assert.equal(call.url, "https://hub.test/api/passport/action");
  assert.equal(call.body.action, "issue_claim");
  assert.equal(call.body.passport_id, ID);
  assert.equal(call.body.claim_sha256, pj.claimCodeDigest(r.claim_code));
  assert.ok(await signatureOk(call.body.wallet.address, call.body.wallet.signature, actionMessageFor(call.body)));
  assert.match(r.claim_code, pj.CLAIM_CODE_RE);
  assert.equal(r.claim_expires_at, "2026-10-28T19:00:00.000Z");
  assert.equal(r.claim_url, `https://hub.test/agents/claim#code=${r.claim_code}`);
  assert.ok(!JSON.stringify(call.body).includes(r.claim_code), "neither the code nor its link goes to Sato Hub");
  const lines = pj.issueClaimLines(r).join("\n");
  assert.match(lines, new RegExp(`New claim code for ${ID} \\(shown once; this computer does not keep it\\): ${r.claim_code}\\nClaim link \\(one click for the owner; shown once\\): https://hub\\.test/agents/claim#code=${r.claim_code}\\n`));
  assert.match(lines, /Send the link to the agent's owner: they open it, sign in on satohub\.ai and press one button to link the passport\. The code is the fallback: signed in on satohub\.ai, they can enter it once instead\. The link and the code expire in 7 days\./);
  assert.match(lines, /Anyone who opens the link \(or enters the code\) within 7 days and signs in becomes the passport's owner, so send it only to the owner\./);
  assert.match(lines, /Earlier unused codes for this passport stop working\./);
  assert.equal(lines.split(r.claim_code).length - 1, 2, "the code on its own line and after # in the link, nothing more");
  for (const f of everything(dir)) {
    assert.ok(!f.text.includes(r.claim_code), `${f.path} holds the new claim code`);
    assert.ok(!f.text.includes(pj.CLAIM_LINK_PATH), `${f.path} holds the claim link`);
  }
  assert.ok(entries().some((e) => e.kind === "passport" && e.status === "claim_issued" && e.passport === ID));
  // Another signing wallet, and another passport named on the command.
  const sol = await pj.issueClaim({ chain: "solana", passport: ID2 }, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner() });
  assert.equal(sol.wallet, `solana:${SOL.address}`);
  assert.equal(hub.calls[1].body.passport_id, ID2);
  assert.ok(await signatureOk(hub.calls[1].body.wallet.address, hub.calls[1].body.wallet.signature, actionMessageFor(hub.calls[1].body)));
  await assert.rejects(pj.issueClaim({ chain: "bnb" }, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, authorize: owner() }), /--chain must be base \(this agent's EVM key\) or solana here/);
  // A refusal makes no code.
  await assert.rejects(pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 403, json: { code: "not_proven", message: "That wallet is not proven on this passport." } }).fetchImpl }), /Sato Hub did not accept this \(not_proven\).*No new code was made\./s);
  // A 200 without an expiry still holds a code (Sato Hub records it before it answers); the expiry is simply unknown.
  const bare = await pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 200, json: { ok: true } }).fetchImpl });
  assert.match(bare.claim_code, pj.CLAIM_CODE_RE);
  assert.equal(bare.claim_expires_at, null);
});

test("issue-claim and prove need a passport: none saved is a plain refusal (and no approval is asked for); a bad id is refused", async () => {
  fresh();
  const asked = [];
  const deps = { keys: KEYS, origin: ORIGIN, authorize: owner(asked), fetchImpl: hubFetch({ status: 200, json: { ok: true } }).fetchImpl };
  await assert.rejects(pj.issueClaim({}, deps), /no Sato Passport saved\. `sato-agent join` makes one/i);
  await assert.rejects(pj.proveWallet({}, deps), /no Sato Passport saved/i);
  await assert.rejects(pj.issueClaim({ passport: "sato:agt:ABC" }, deps), /--passport must be a Sato Passport id/);
  assert.equal(asked.length, 0);
});

test("prove: for a passport made before joins existed, this bot's wallet signs prove_wallet; the id is saved only once Sato Hub accepted it", async () => {
  const dir = fresh();
  const hub = hubFetch({ status: 200, json: { ok: true } });
  const asked = [];
  const r = await pj.proveWallet({ passport: ID }, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at), authorize: owner(asked) });
  assert.deepEqual(asked[0].intent, { cmd: "passport prove", passport: ID, wallet: `evm:${EVM.address}`, host: "hub.test" });
  assert.equal(r.passport_id, ID);
  const call = hub.calls[0];
  assert.equal(call.url, "https://hub.test/api/passport/action");
  assert.equal(call.body.action, "prove_wallet");
  assert.ok(await signatureOk(call.body.wallet.address, call.body.wallet.signature, actionMessageFor(call.body)));
  assert.equal(savedPassport(), ID);
  assert.ok(entries().some((e) => e.kind === "passport" && e.status === "wallet_proven"));
  void dir;
  // Refused: nothing saved.
  fresh();
  await assert.rejects(pj.proveWallet({ passport: ID }, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 403, json: { code: "not_listed_wallet", message: "That is not the wallet this passport lists." } }).fetchImpl }), /Sato Hub did not accept this \(not_listed_wallet\).*Nothing was saved\./s);
  assert.equal(savedPassport(), null);
});

test("passport status: the saved id and its page, from settings alone (no network call), and plain words when nothing is saved", async () => {
  fresh();
  const real = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("no network in passport status");
  };
  try {
    assert.deepEqual(pj.passportStatusLines(pj.passportStatus()), ["No Sato Passport is saved here. `sato-agent join` makes one: it is free, and it makes this agent public on satohub.ai."]);
    assert.equal(pj.passportStatus().passport, null);
    await pj.joinPassport({ name: "Grok Trader" }, { keys: KEYS, origin: ORIGIN, authorize: owner(), now: new Date(V.issued_at), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
    const s = pj.passportStatus();
    assert.equal(s.passport, ID);
    assert.equal(s.lookup_url, "https://satohub.ai/passport/exmpexmpexmp");
    assert.equal(s.joined, true);
    assert.equal(s.name, "Grok Trader");
    const lines = pj.passportStatusLines(s).join("\n");
    assert.match(lines, /Sato Passport: sato:agt:exmpexmpexmp\n {2}Page: {4}https:\/\/satohub\.ai\/passport\/exmpexmpexmp\n {2}Profile: https:\/\/satohub\.ai\/passport\/exmpexmpexmp\/profile\n {2}Joined: {2}/);
    // An id only given to `register --passport` is shown as such.
    const dir = fresh();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ schema: "sato-agent.settings/v1", passport: ID2 }) + "\n", { mode: 0o600 });
    const linked = pj.passportStatus();
    assert.equal(linked.joined, false);
    assert.match(pj.passportStatusLines(linked).join("\n"), /not from here: this id was given to `register --passport`, not made by `join`\./);
    // A hand-edited join record that does not fit reads as none.
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ schema: "sato-agent.settings/v1", passport_join: { passport_id: "nope" } }) + "\n", { mode: 0o600 });
    assert.equal(pj.joinedPassport(), null);
    assert.equal(pj.passportStatus().passport, null);
  } finally {
    globalThis.fetch = real;
  }
});

test("nothing the join flow prints uses the words verified, safe, secure, trusted or audited, and it never says more than 'proves control of the wallet key and makes the passport public'", async () => {
  fresh();
  const r = await pj.joinPassport({ name: "Grok Trader" }, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
  const url = pj.claimLink("SATO-AAAA-AAAA-AAAA", ORIGIN);
  const printed = [
    ...pj.joinLines(r),
    ...pj.issueClaimLines({ passport_id: ID, claim_code: "SATO-AAAA-AAAA-AAAA", claim_url: url }),
    ...pj.issueClaimLines({ passport_id: ID, claim_code: "SATO-AAAA-AAAA-AAAA", claim_url: url, pending: true, claim_effective_at: null, claim_expires_at: null }),
    pj.JOIN_SCOPE_NOTE,
    pj.CLAIM_INSTRUCTION,
    pj.CLAIM_LINK_WARNING,
    pj.CLAIM_LINK_WARNING_WAITING,
    pj.claimInstructionWaiting(null),
  ];
  for (const l of printed) assert.doesNotMatch(l, BANNED, l);
  assert.equal(pj.JOIN_SCOPE_NOTE, "Joining proves control of this agent's wallet key and makes its passport public on satohub.ai. It says nothing else about the agent: not its code, not who owns it.");
  for (const code of ["bad_request", "bad_wallet", "stale", "bad_name", "wallet_declared_legacy", "wallet_taken", "rate_limited"]) assert.doesNotMatch(pj.explainRefusal(code, 0) ?? "", BANNED, code);
  assert.equal(pj.explainRefusal("never_seen_before", 0), null, "an unknown code is not explained by guesswork");
});

// ---------------------------------------------------------------- rule D20 in process: a waiting claim code, keep, cancel-claim, pending

const T0 = "2026-10-31T12:00:00.000Z";
const T1 = "2026-11-03T12:00:00.000Z";
const T7 = "2026-11-10T12:00:00.000Z";

/** A joined bot with a saved passport, so the D20 commands have an id to act on. */
async function joinedBot() {
  const dir = fresh();
  await pj.joinPassport({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
  return dir;
}
const passportRows = () => entries().filter((e) => e.kind === "passport");

test("issue-claim on a passport with more than one wallet: the answer says the code is WAITING, so the kit prints when it starts, that the working code keeps working, who can cancel it, and never says the earlier codes stop at once or that it expires in 7 days", async () => {
  const dir = await joinedBot();
  const hub = hubFetch({ status: 200, json: { ok: true, action: "issue_claim", passport_id: ID, pending: true, effective_at: T1, claim_effective_at: T1, claim_expires_at: T7, note: "This passport has more than one wallet, so the new claim code works from 2026-11-03T12:00:00.000Z, not before." } });
  const asked = [];
  const r = await pj.issueClaim({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(T0), authorize: async (intent, card) => asked.push({ intent, card }) });
  assert.equal(r.pending, true);
  assert.equal(r.claim_effective_at, T1);
  assert.equal(r.claim_expires_at, T7);
  assert.match(r.note, /more than one wallet/);
  assert.match(r.claim_code, pj.CLAIM_CODE_RE);
  const text = pj.issueClaimLines(r).join("\n");
  assert.match(text, new RegExp(`New claim code for ${ID} \\(shown once; this computer does not keep it\\): ${r.claim_code}`));
  // The waiting code still prints its link, which works from the moment the code does.
  assert.equal(r.claim_url, `https://hub.test/agents/claim#code=${r.claim_code}`);
  assert.match(text, new RegExp(`\\nClaim link \\(one click for the owner once the code starts working; shown once\\): https://hub\\.test/agents/claim#code=${r.claim_code}\\n`));
  assert.match(text, /Send the link to the agent's owner: once the code starts working \(the link works from then too\), they open it, sign in on satohub\.ai and press one button to link the passport\./);
  assert.match(text, /Anyone who opens the link \(or enters the code\) in the 7 days after it starts working and signs in becomes the passport's owner, so send it only to the owner\./);
  assert.doesNotMatch(text, /within 7 days/, "the 7 days run from when the code starts, not from now");
  assert.match(text, new RegExp(`It starts working at ${T1.replace(/\./g, "\\.")}, not before\\. The code that works now keeps working until then\\.`));
  assert.match(text, new RegExp(`any wallet on this passport, this bot's included, can cancel it \\(here: \`sato-agent passport cancel-claim --passport ${ID}\`\\)`));
  assert.match(text, /so can the linked owner on satohub\.ai/);
  assert.match(text, new RegExp(`The link and the code expire at ${T7.replace(/\./g, "\\.")}\\.`));
  assert.match(text, /When it starts, the earlier unused codes stop working\./);
  assert.match(text, /Note from Sato Hub: This passport has more than one wallet/);
  assert.doesNotMatch(text, /Earlier unused codes for this passport stop working/, "not as if immediate");
  assert.doesNotMatch(text, /expires? in 7 days/);
  assert.doesNotMatch(text, BANNED);
  // The approval card says, before anything is signed, that with more than one wallet the code waits 72 hours.
  const card = asked[0].card.join("\n");
  assert.match(card, /more than one wallet it waits 72 hours before it works/);
  assert.match(card, /the code that works now keeps working until then/);
  assert.match(card, /one wallet it works at once and the earlier unused codes stop working/);
  assert.match(card, /cannot always know how many wallets/);
  // The ledger holds public facts only, plus that the code is waiting.
  const row = passportRows().find((e) => e.status === "claim_issued");
  assert.equal(row.pending, true);
  assert.deepEqual(Object.keys(row).filter((k) => !["id", "ts", "prev"].includes(k)).sort(), ["kind", "passport", "pending", "status", "wallet_chain"]);
  for (const f of everything(dir)) assert.ok(!f.text.includes(r.claim_code), `${f.path} holds the claim code`);
  // A waiting code without a usable time: still waiting; the kit says it does not know the time and never invents one.
  const odd = await pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 200, json: { ok: true, pending: true, claim_effective_at: "soon", claim_expires_at: 12 } }).fetchImpl });
  assert.equal(odd.pending, true);
  assert.equal(odd.claim_effective_at, null);
  assert.equal(odd.claim_expires_at, null);
  const oddText = pj.issueClaimLines(odd).join("\n");
  assert.match(oddText, /starts working 72 hours after it was asked for \(Sato Hub did not give the time\), not before/);
  assert.match(oddText, /The link and the code expire 7 days after the code starts working\./);
  assert.doesNotMatch(oddText, /Earlier unused codes for this passport stop working|expires? in 7 days/);
  // `effective_at` alone (the answer also names it that way) is read when claim_effective_at is missing.
  const alias = await pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 200, json: { ok: true, pending: true, effective_at: T1, claim_expires_at: T7 } }).fetchImpl });
  assert.equal(alias.claim_effective_at, T1);
});

test("issue-claim on a passport with one wallet: pending false (or no `pending` at all, as before D20) is the works-at-once case, printed as before, and nothing about waiting", async () => {
  await joinedBot();
  for (const json of [{ ok: true, pending: false, claim_effective_at: null, claim_expires_at: T7 }, { ok: true, claim_expires_at: T7 }, { ok: true, pending: "true", claim_effective_at: T1, claim_expires_at: T7 }]) {
    const r = await pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: hubFetch({ status: 200, json }).fetchImpl });
    assert.equal(r.pending, false, JSON.stringify(json));
    assert.equal(r.claim_effective_at, null);
    assert.equal(r.claim_expires_at, T7);
    const text = pj.issueClaimLines(r).join("\n");
    assert.match(text, /The link and the code expire in 7 days\./);
    assert.match(text, /\nClaim link \(one click for the owner; shown once\): https:\/\/hub\.test\/agents\/claim#code=SATO-/);
    assert.match(text, /Earlier unused codes for this passport stop working\./);
    assert.doesNotMatch(text, /starts working|cancel-claim|Note from Sato Hub/);
  }
});

test("keep: the owner's approval first (it names the wallet kept), then one signed keep_wallet; `keep` is in the body only for another wallet; the answer is read; a public ledger line, nothing secret", async () => {
  const dir = await joinedBot();
  const order = [];
  const hub = hubFetch(() => (order.push("post"), { status: 200, json: { ok: true, action: "keep_wallet", passport_id: ID, kept: `evm:${EVM.address}`, removal_cancelled: true, wallets: [] } }));
  const asked = [];
  const deps = { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at), authorize: async (intent, card) => (order.push("authorize"), asked.push({ intent, card })) };
  const r = await pj.keepWallet({}, deps);
  assert.deepEqual(order, ["authorize", "post"]);
  assert.deepEqual(asked[0].intent, { cmd: "passport keep", passport: ID, wallet: `evm:${EVM.address}`, keep: `evm:${EVM.address}`, host: "hub.test" });
  const card = asked[0].card.join("\n");
  assert.match(card, /Keep EVM 0x[0-9a-f]{40} on sato:agt:exmpexmpexmp: this cancels a removal of that wallet that is waiting to take effect\. It moves no funds\./);
  assert.match(card, /a removal the owner asked for only the owner cancels \(on satohub\.ai\)/);
  assert.match(card, /never the wallet being removed/);
  assert.match(card, /Only the primary wallet may keep another wallet/);
  assert.match(card, /Nothing has been signed or sent\./);
  assert.doesNotMatch(card, BANNED);
  const call = hub.calls[0];
  assert.equal(call.url, "https://hub.test/api/passport/action");
  assert.equal(call.body.action, "keep_wallet");
  assert.equal("keep" in call.body, false, "the signer keeps itself: no `keep` field");
  assert.ok(await signatureOk(call.body.wallet.address, call.body.wallet.signature, actionMessageFor(call.body)));
  assert.equal(call.body.wallet.signature, (await pj.buildActionRequest({ action: "keep_wallet", passportId: ID, signer: EVM_SIGNER, issuedAt: V.issued_at })).wallet.signature);
  assert.deepEqual(r, { passport_id: ID, wallet: `evm:${EVM.address}`, kept: `evm:${EVM.address}`, removal_cancelled: true });
  const text = pj.keepWalletLines(r).join("\n");
  assert.match(text, new RegExp(`Kept evm:${EVM.address} on ${ID}: its waiting removal was cancelled\\.`));
  assert.match(text, /Nothing else was changed, and no funds moved\./);
  assert.doesNotMatch(text, BANNED);
  // Another wallet (the primary naming one): named in the body, the signed message and the approval.
  const other = await pj.keepWallet({ wallet: SOL.address }, deps);
  assert.equal(asked[1].intent.keep, `solana:${SOL.address}`);
  assert.equal(asked[1].intent.wallet, `evm:${EVM.address}`);
  assert.equal(hub.calls[1].body.keep, SOL.address);
  assert.ok(await signatureOk(hub.calls[1].body.wallet.address, hub.calls[1].body.wallet.signature, actionMessageFor(hub.calls[1].body)));
  assert.equal(other.kept, `solana:${SOL.address}`);
  // The Solana key can keep itself too (--chain solana).
  await pj.keepWallet({ chain: "solana" }, deps);
  assert.equal(hub.calls[2].body.wallet.address, SOL.address);
  assert.equal("keep" in hub.calls[2].body, false);
  // An answer that does not say a removal was cancelled is not reported as one.
  const vague = await pj.keepWallet({}, { ...deps, fetchImpl: hubFetch({ status: 200, json: { ok: true } }).fetchImpl });
  assert.equal(vague.removal_cancelled, false);
  assert.match(pj.keepWalletLines(vague).join("\n"), /did not say that a removal was cancelled/);
  // A bad --wallet is refused before the approval is asked for.
  const before = asked.length;
  await assert.rejects(pj.keepWallet({ wallet: "sunny-otter" }, deps), /--wallet must be the EVM or Solana address/);
  assert.equal(asked.length, before);
  // Public facts only in the ledger.
  const rows = passportRows().filter((e) => e.status === "wallet_kept");
  assert.equal(rows.length, 4);
  assert.deepEqual(Object.keys(rows[0]).filter((k) => !["id", "ts", "prev"].includes(k)).sort(), ["kind", "passport", "status", "wallet_chain"]);
  for (const f of everything(dir)) assert.ok(!f.text.includes(V.keys.evm_private_key.slice(2)) && !f.text.includes(V.keys.solana_seed_hex), `${f.path} holds a key`);
  // Without an approval hook nothing is signed.
  const none = hubFetch({ status: 200, json: { ok: true } });
  await assert.rejects(pj.keepWallet({}, { keys: KEYS, origin: ORIGIN, fetchImpl: none.fetchImpl }), /needs the owner's approval; nothing was signed/);
  assert.equal(none.calls.length, 0);
});

test("cancel-claim: the owner's approval first, then one signed cancel_claim; the answer is read; the ledger holds public facts; nothing is signed without the approval", async () => {
  const dir = await joinedBot();
  const order = [];
  const hub = hubFetch(() => (order.push("post"), { status: 200, json: { ok: true, action: "cancel_claim", passport_id: ID, claim_cancelled: true } }));
  const asked = [];
  const deps = { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at), authorize: async (intent, card) => (order.push("authorize"), asked.push({ intent, card })) };
  const r = await pj.cancelClaim({}, deps);
  assert.deepEqual(order, ["authorize", "post"]);
  assert.deepEqual(asked[0].intent, { cmd: "passport cancel-claim", passport: ID, wallet: `evm:${EVM.address}`, host: "hub.test" });
  assert.match(asked[0].card.join("\n"), /Cancel the new owner claim code of sato:agt:exmpexmpexmp that is waiting to start working\. The claim code that works now is not touched\. It moves no funds\./);
  const call = hub.calls[0];
  assert.equal(call.body.action, "cancel_claim");
  assert.deepEqual(Object.keys(call.body).sort(), ["action", "issued_at", "passport_id", "wallet"]);
  assert.ok(await signatureOk(call.body.wallet.address, call.body.wallet.signature, actionMessageFor(call.body)));
  assert.deepEqual(r, { passport_id: ID, wallet: `evm:${EVM.address}`, claim_cancelled: true });
  const text = pj.cancelClaimLines(r).join("\n");
  assert.match(text, new RegExp(`Cancelled the new claim code of ${ID} that was waiting to start working\\.`));
  assert.match(text, /A claim code that already works keeps working\./);
  assert.doesNotMatch(text, BANNED);
  const sol = await pj.cancelClaim({ chain: "solana", passport: ID2 }, deps);
  assert.equal(hub.calls[1].body.wallet.address, SOL.address);
  assert.equal(hub.calls[1].body.passport_id, ID2);
  assert.equal(sol.claim_cancelled, true);
  const vague = await pj.cancelClaim({}, { ...deps, fetchImpl: hubFetch({ status: 200, json: { ok: true } }).fetchImpl });
  assert.equal(vague.claim_cancelled, false);
  assert.match(pj.cancelClaimLines(vague).join("\n"), /did not say that a waiting code was cancelled/);
  const rows = passportRows().filter((e) => e.status === "claim_cancelled");
  assert.equal(rows.length, 3);
  assert.deepEqual(Object.keys(rows[0]).filter((k) => !["id", "ts", "prev"].includes(k)).sort(), ["kind", "passport", "status", "wallet_chain"]);
  for (const f of everything(dir)) assert.ok(!f.text.includes(V.keys.evm_private_key.slice(2)), `${f.path} holds a key`);
  const none = hubFetch({ status: 200, json: { ok: true } });
  await assert.rejects(pj.cancelClaim({}, { keys: KEYS, origin: ORIGIN, fetchImpl: none.fetchImpl }), /needs the owner's approval; nothing was signed/);
  assert.equal(none.calls.length, 0);
});

test("the D20 refusals get plain sentences with Sato Hub's own words and next steps: cancel_not_allowed, nothing_pending, under_removal, not_authorized, wallet_not_on_passport; a refusal writes no ledger line", async () => {
  await joinedBot();
  const before = passportRows().length;
  const codes = {
    cancel_not_allowed: [403, /This wallet may not cancel that change\. Who may cancel depends on who asked.*a change the owner asked for only by the owner\. The linked owner can cancel anything, on satohub\.ai/],
    nothing_pending: [409, /Nothing of that kind is waiting on the passport, so there was nothing to cancel/],
    under_removal: [403, /waiting to be removed by the primary wallet or the owner\. Until it is gone it can only remove itself/],
    not_authorized: [403, /not on the passport, so it cannot sign for it/],
    wallet_not_on_passport: [404, /not on the passport \(this bot's own wallet, or for `passport keep` the one --wallet names\)/],
  };
  const run = {
    keep: (f) => pj.keepWallet({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: f }),
    cancel: (f) => pj.cancelClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: f }),
    pending: (f) => pj.readPending({}, { keys: KEYS, origin: ORIGIN, fetchImpl: f }),
    issue: (f) => pj.issueClaim({}, { keys: KEYS, origin: ORIGIN, authorize: owner(), fetchImpl: f }),
  };
  for (const [code, [status, re]] of Object.entries(codes)) {
    for (const [what, go] of Object.entries(run)) {
      await assert.rejects(go(hubFetch({ status, json: { code, error: `server words for ${code}`, next: ["Do this first."] } }).fetchImpl), (e) => {
        assert.ok(e instanceof PlainError, `${what} ${code}`);
        assert.match(e.message, new RegExp(`^Sato Hub did not accept this \\(${code}\\): `));
        assert.match(e.message, re);
        assert.match(e.message, new RegExp(`Sato Hub says: server words for ${code}`));
        assert.match(e.message, /Next:\n {2}- Do this first\.\n(Nothing was changed|No new code was made)\.$/);
        assert.doesNotMatch(e.message, BANNED);
        assert.equal(e.code, code);
        return true;
      }, `${what} ${code}`);
    }
  }
  assert.equal(passportRows().length, before, "a refused request writes no ledger line");
  // 200 with ok:false is a refusal too.
  await assert.rejects(run.keep(hubFetch({ status: 200, json: { ok: false, code: "cancel_not_allowed", error: "no" } }).fetchImpl), /\(cancel_not_allowed\)/);
  await assert.rejects(run.pending(hubFetch({ status: 200, json: { ok: false, code: "not_authorized", error: "no" } }).fetchImpl), /\(not_authorized\)/);
});

/** Sato Hub's answer to read_pending (the shape passport_wallet_view returns, in the HTTP wrapper), with `extra` laid over it. */
const viewAnswer = (extra = {}) => ({
  status: 200,
  json: {
    ok: true,
    action: "read_pending",
    passport_id: ID,
    wallets: [
      { chain: "evm", address: EVM.address, primary: true, removal: null },
      { chain: "solana", address: SOL.address, primary: false, removal: { requested_by: "wallet", effective_at: T1 } },
    ],
    pending: { primary_change: null, claim: null, unlink: null },
    owner_linked: true,
    you: { wallet: `evm:${EVM.address}`, primary: true, under_removal_by: null },
    ...extra,
  },
});

test("mayCancelRemoval is the server's rule: the owner's removal never by signing; the primary's only by the primary; any other wallet's by the wallet itself or the primary; an unknown asker, never", () => {
  const table = [
    ["owner", false, false, false], ["owner", true, false, false], ["owner", false, true, false], ["owner", true, true, false],
    ["primary", false, false, false], ["primary", true, false, false], ["primary", false, true, true], ["primary", true, true, true],
    ["wallet", false, false, false], ["wallet", true, false, true], ["wallet", false, true, true], ["wallet", true, true, true],
    ["admin", true, true, false], [undefined, true, true, false], [null, false, true, false],
  ];
  for (const [kind, isTarget, isPrimary, want] of table) assert.equal(pj.mayCancelRemoval(kind, { isTarget, isPrimary }), want, `${kind} target=${isTarget} primary=${isPrimary}`);
});

test("pending: one signed read_pending, NO approval hook needed, no ledger line; the answer is parsed into wallets, a waiting removal with who asked, and what this wallet can do", async () => {
  const dir = await joinedBot();
  const rowsBefore = entries().length;
  const hub = hubFetch(viewAnswer());
  const r = await pj.readPending({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: ORIGIN, now: new Date(V.issued_at) });
  assert.equal(hub.calls.length, 1);
  assert.equal(hub.calls[0].url, "https://hub.test/api/passport/action");
  assert.equal(hub.calls[0].body.action, "read_pending");
  assert.deepEqual(Object.keys(hub.calls[0].body).sort(), ["action", "issued_at", "passport_id", "wallet"]);
  assert.ok(await signatureOk(hub.calls[0].body.wallet.address, hub.calls[0].body.wallet.signature, actionMessageFor(hub.calls[0].body)));
  assert.equal(hub.calls[0].init.headers["user-agent"], `sato-agent/${(await import("../src/version.js")).VERSION}`, "the kit's own User-Agent");
  assert.equal(entries().length, rowsBefore, "a read writes nothing to the ledger");
  assert.equal(r.passport_id, ID);
  assert.equal(r.wallet, `evm:${EVM.address}`);
  assert.deepEqual(r.wallets, [
    { chain: "evm", address: EVM.address, primary: true, removal: null },
    { chain: "solana", address: SOL.address, primary: false, removal: { requested_by: "wallet", effective_at: T1 } },
  ]);
  assert.deepEqual(r.pending, { primary_change: null, claim: null, unlink: null });
  assert.equal(r.owner_linked, true);
  assert.deepEqual(r.you, { wallet: `evm:${EVM.address}`, primary: true, under_removal_by: null });
  // This bot's wallet is the primary: it may cancel a removal another wallet asked for.
  assert.deepEqual(r.you_can, { keep: [`solana:${SOL.address}`], cancel_claim: false });
  const text = pj.passportPendingLines(r).join("\n");
  assert.match(text, new RegExp(`What is waiting on ${ID} \\(read with a signature from evm:${EVM.address}\\):`));
  assert.match(text, new RegExp(`evm:${EVM.address} \\(primary\\) \\(this bot's wallet\\)`));
  assert.match(text, new RegExp(`solana:${SOL.address}\\n`));
  assert.match(text, new RegExp(`REMOVAL of solana:${SOL.address}, asked for by a wallet other than the primary; it takes effect at ${T1.replace(/\./g, "\\.")}\\.`));
  assert.match(text, /The wallet being removed can cancel it with `passport keep` signed by that wallet; the primary wallet or the linked owner \(on satohub\.ai\) can too\./);
  assert.match(text, new RegExp(`This bot's wallet can: \`sato-agent passport keep --wallet ${SOL.address} --passport ${ID}\`\\.`));
  assert.match(text, /Owner account: linked\./);
  assert.match(text, /is the primary wallet; it is not waiting to be removed\./);
  assert.match(text, /This only reads what is waiting\. Nothing was changed, and no funds moved\./);
  assert.doesNotMatch(text, BANNED);
  for (const f of everything(dir)) assert.ok(!f.text.includes(V.keys.evm_private_key.slice(2)), `${f.path} holds a key`);
});

test("pending: a removal asked for by the owner, by the primary, or by another wallet is described by who asked and who can cancel it, from this wallet's point of view", async () => {
  await joinedBot();
  const read = (extra, signer = "base") => pj.readPending({ chain: signer }, { keys: KEYS, origin: ORIGIN, fetchImpl: hubFetch(viewAnswer(extra)).fetchImpl });
  const removal = (by, who = "solana") => ({
    wallets: [
      { chain: "evm", address: EVM.address, primary: true, removal: who === "evm" ? { requested_by: by, effective_at: T1 } : null },
      { chain: "solana", address: SOL.address, primary: false, removal: who === "solana" ? { requested_by: by, effective_at: T1 } : null },
    ],
  });
  // Owner asked: no wallet can cancel it, this one included (it is the primary).
  const owned = await read(removal("owner"));
  assert.deepEqual(owned.you_can.keep, []);
  const ownedText = pj.passportPendingLines(owned).join("\n");
  assert.match(ownedText, /asked for by the linked owner/);
  assert.match(ownedText, /only the owner can cancel it, on satohub\.ai\. No wallet can\./);
  assert.doesNotMatch(ownedText, /This bot's wallet can:/);
  // Primary asked (this bot IS the primary): the wallet being removed cannot cancel it; this bot can.
  const byPrimary = await read(removal("primary"));
  assert.deepEqual(byPrimary.you_can.keep, [`solana:${SOL.address}`]);
  const pText = pj.passportPendingLines(byPrimary).join("\n");
  assert.match(pText, /asked for by the primary wallet/);
  assert.match(pText, /the wallet being removed cannot cancel it\. Only the primary wallet or the linked owner \(on satohub\.ai\) can\./);
  assert.match(pText, new RegExp(`This bot's wallet can: \`sato-agent passport keep --wallet ${SOL.address} --passport ${ID}\`\\.`), "the command names the passport it read");
  // The same removal seen from the Solana wallet (not the primary, and the one being removed): it cannot, and it is told it is under removal.
  const asTarget = await read({ ...removal("primary"), you: { wallet: `solana:${SOL.address}`, primary: false, under_removal_by: "primary" } }, "solana");
  assert.deepEqual(asTarget.you_can, { keep: [], cancel_claim: false });
  const tText = pj.passportPendingLines(asTarget).join("\n");
  assert.match(tText, new RegExp(`This bot's wallet solana:${SOL.address}: is not the primary wallet; it is waiting to be removed, asked for by the primary wallet\\.`));
  assert.match(tText, /Until it is gone this wallet can only remove itself; it cannot cancel anything\./);
  assert.doesNotMatch(tText, /This bot's wallet can:/);
  // Another wallet asked, and this bot's wallet is the one being removed (not primary): it can keep itself.
  const selfView = await read({ wallets: [{ chain: "evm", address: EVM.address, primary: false, removal: { requested_by: "wallet", effective_at: T1 } }, { chain: "solana", address: SOL.address, primary: true, removal: null }], you: { wallet: `evm:${EVM.address}`, primary: false, under_removal_by: "wallet" } });
  assert.deepEqual(selfView.you_can.keep, [`evm:${EVM.address}`]);
  const sText = pj.passportPendingLines(selfView).join("\n");
  assert.match(sText, new RegExp(`This bot's wallet can: \`sato-agent passport keep --passport ${ID}\`\\.`));
  assert.match(sText, /it is waiting to be removed, asked for by a wallet other than the primary\./);
  assert.doesNotMatch(sText, /Until it is gone this wallet can only remove itself/, "a wallet-asked removal does not silence the wallet");
  // The same, read with the Solana key: the suggested command signs with the Solana key too (the commands default to the EVM key).
  const solSelf = await read({ wallets: [{ chain: "evm", address: EVM.address, primary: true, removal: null }, { chain: "solana", address: SOL.address, primary: false, removal: { requested_by: "wallet", effective_at: T1 } }], pending: { primary_change: null, claim: { requested_by: `evm:${EVM.address}`, effective_at: T1 }, unlink: null }, you: { wallet: `solana:${SOL.address}`, primary: false, under_removal_by: "wallet" } }, "solana");
  assert.deepEqual(solSelf.you_can, { keep: [`solana:${SOL.address}`], cancel_claim: true });
  const solText = pj.passportPendingLines(solSelf).join("\n");
  assert.match(solText, new RegExp(`This bot's wallet can: \`sato-agent passport keep --passport ${ID} --chain solana\`\\.`));
  assert.match(solText, new RegExp(`This bot's wallet can: \`sato-agent passport cancel-claim --passport ${ID} --chain solana\`\\.`));
  assert.equal(pj.sameTargetFlags(ID, `evm:${EVM.address}`), ` --passport ${ID}`);
  // Not the target and not the primary: it can cancel nothing.
  const bystander = await read({ ...removal("wallet", "evm"), you: { wallet: `solana:${SOL.address}`, primary: false, under_removal_by: null } }, "solana");
  assert.deepEqual(bystander.you_can.keep, []);
  // Not even a claim: cancel_claim needs a waiting claim, and a wallet under a primary/owner removal cannot.
  const claimView = await read({ pending: { primary_change: null, claim: { requested_by: `evm:${EVM.address}`, effective_at: T1 }, unlink: null } });
  assert.equal(claimView.you_can.cancel_claim, true);
  const silencedClaim = await read({ pending: { primary_change: null, claim: { requested_by: `evm:${EVM.address}`, effective_at: T1 }, unlink: null }, you: { wallet: `evm:${EVM.address}`, primary: false, under_removal_by: "owner" } });
  assert.equal(silencedClaim.you_can.cancel_claim, false);
});

test("pending: a waiting primary change, claim code and owner unlink are each described with the time and who can cancel them; nothing waiting says so", async () => {
  await joinedBot();
  const read = (extra) => pj.readPending({}, { keys: KEYS, origin: ORIGIN, fetchImpl: hubFetch(viewAnswer(extra)).fetchImpl });
  const all = await read({
    wallets: [{ chain: "evm", address: EVM.address, primary: true, removal: null }],
    pending: {
      primary_change: { wallet: `evm:0x${"cd".repeat(20)}`, requested_by: "wallet", effective_at: T1 },
      claim: { requested_by: `solana:${SOL.address}`, effective_at: T1 },
      unlink: { effective_at: T7 },
    },
    owner_linked: false,
  });
  assert.deepEqual(all.pending.primary_change, { wallet: `evm:0x${"cd".repeat(20)}`, requested_by: "wallet", effective_at: T1 });
  assert.deepEqual(all.pending.claim, { requested_by: `solana:${SOL.address}`, effective_at: T1 });
  assert.deepEqual(all.pending.unlink, { effective_at: T7 });
  assert.equal(all.owner_linked, false);
  const text = pj.passportPendingLines(all).join("\n");
  assert.match(text, new RegExp(`CHANGE OF PRIMARY WALLET to evm:0x${"cd".repeat(20)}, asked for by a wallet other than the primary; it takes effect at ${T1.replace(/\./g, "\\.")}\\.`));
  assert.match(text, /The current primary wallet can cancel it \(this kit has no command for that\); the linked owner can too, on satohub\.ai\./);
  assert.match(text, new RegExp(`NEW OWNER CLAIM CODE \\(asked for by solana:${SOL.address}\\); it starts working at ${T1.replace(/\./g, "\\.")}\\. The code that works now keeps working until then\\.`));
  assert.match(text, new RegExp(`Any wallet on this passport can cancel it with \`passport cancel-claim\`; so can the owner \\(none is linked yet; once one is, on satohub\\.ai\\)\\. This bot's wallet can: \`sato-agent passport cancel-claim --passport ${ID}\`\\.`));
  assert.match(text, new RegExp(`UNLINK of the owner account; it takes effect at ${T7.replace(/\./g, "\\.")}\\.`));
  assert.match(text, /No signature from a wallet cancels it\. Only the linked owner can, on satohub\.ai\./);
  assert.match(text, /Owner account: none linked yet\./);
  // An owner-asked primary change: only the owner.
  const ownerPrimary = await read({ pending: { primary_change: { wallet: `evm:0x${"cd".repeat(20)}`, requested_by: "owner", effective_at: T1 }, claim: null, unlink: null } });
  assert.match(pj.passportPendingLines(ownerPrimary).join("\n"), /asked for by the linked owner.*\n\s+Only the linked owner can cancel it, on satohub\.ai\./);
  // Nothing waiting.
  const empty = await read({ wallets: [{ chain: "evm", address: EVM.address, primary: true, removal: null }] });
  const emptyText = pj.passportPendingLines(empty).join("\n");
  assert.match(emptyText, /Waiting to take effect:\n {2}Nothing\./);
  assert.deepEqual(empty.you_can, { keep: [], cancel_claim: false });
  assert.doesNotMatch(emptyText + text, BANNED);
});

test("pending: odd or malformed answers never crash; what cannot be read is left out, an unknown asker is shown as unknown (and cancels nothing), and an answer for another passport is refused", async () => {
  fresh();
  const parse = (body, me = EVM) => pj.parsePendingView(body, ID, me);
  // Not an answer about this passport at all: a plain refusal, nothing shown.
  for (const bad of [null, undefined, [], "x", 7, {}, { passport_id: ID2 }, { passport_id: 7 }, { ok: true }]) assert.throws(() => parse(bad), (e) => e instanceof PlainError && /was not about this passport, or not understood/.test(e.message), JSON.stringify(bad));
  // Only the id: an empty, valid view; the owner is "not said", nothing waits.
  const bare = parse({ passport_id: ID });
  assert.deepEqual(bare.wallets, []);
  assert.deepEqual(bare.pending, { primary_change: null, claim: null, unlink: null });
  assert.equal(bare.owner_linked, null);
  assert.deepEqual(bare.you, { wallet: `evm:${EVM.address}`, primary: false, under_removal_by: null });
  const bareText = pj.passportPendingLines(bare).join("\n");
  assert.match(bareText, /\(Sato Hub listed none\)/);
  assert.match(bareText, /Owner account: Sato Hub did not say whether one is linked\./);
  assert.match(bareText, /Nothing\./);
  // Wrong types everywhere: no throw.
  const junk = parse({ passport_id: ID, wallets: "many", pending: "yes", owner_linked: "true", you: [] });
  assert.deepEqual(junk.wallets, []);
  assert.equal(junk.owner_linked, null);
  assert.doesNotThrow(() => pj.passportPendingLines(junk));
  for (const pending of [null, 5, [], { primary_change: "x", claim: 3, unlink: [] }, { primary_change: {}, claim: {}, unlink: {} }]) {
    const v = parse({ passport_id: ID, pending });
    assert.deepEqual(v.pending, { primary_change: null, claim: null, unlink: null }, JSON.stringify(pending));
  }
  // Wallet entries that are not wallets are skipped; labels and objects are both read; an upper-case EVM address is still this bot's.
  const entries2 = parse({
    passport_id: ID,
    wallets: [null, 5, "nope", { address: "zzz" }, { chain: "evm" }, [], `evm:${EVM.address}`, { chain: "solana", address: SOL.address, primary: "yes" }, { address: EVM.address.toUpperCase().replace("0X", "0x"), primary: true }],
  });
  assert.deepEqual(entries2.wallets.map((w) => [w.chain, w.address, w.primary]), [["evm", EVM.address, false], ["solana", SOL.address, false], ["evm", EVM.address, true]]);
  assert.equal(entries2.you.primary, true, "the entry for this bot's own wallet says primary, found whatever the case of the address");
  // At most 16 wallets are read.
  assert.equal(parse({ passport_id: ID, wallets: Array.from({ length: 40 }, (_, i) => ({ chain: "evm", address: `0x${(i + 16).toString(16).padStart(40, "a")}` })) }).wallets.length, 16);
  // A removal object with nothing readable in it is not a removal; one with a kind or a time is, even without the other.
  const rm = (removal) => parse({ passport_id: ID, wallets: [{ chain: "solana", address: SOL.address, removal }] }).wallets[0].removal;
  assert.equal(rm({}), null);
  assert.equal(rm("soon"), null);
  assert.equal(rm({ requested_by: 7, effective_at: "not a date" }), null);
  assert.deepEqual(rm({ requested_by: "primary" }), { requested_by: "primary", effective_at: null });
  assert.deepEqual(rm({ effective_at: T1 }), { requested_by: "unknown", effective_at: T1 });
  // An asker the kit does not know ("admin", "root", "Owner") is "unknown": shown as such, and it grants this wallet nothing, even as the primary.
  const unknown = parse({ passport_id: ID, wallets: [{ chain: "evm", address: EVM.address, primary: true }, { chain: "solana", address: SOL.address, removal: { requested_by: "admin", effective_at: T1 } }], you: { wallet: `evm:${EVM.address}`, primary: true } });
  assert.equal(unknown.wallets[1].removal.requested_by, "unknown");
  assert.deepEqual(unknown.you_can.keep, []);
  const uText = pj.passportPendingLines(unknown).join("\n");
  assert.match(uText, /asked for by someone this kit does not recognize/);
  assert.match(uText, /does not know who asked for it, so it cannot say who can cancel it\. The linked owner can, on satohub\.ai\./);
  assert.doesNotMatch(uText, /This bot's wallet can:/);
  for (const by of ["Owner", "PRIMARY", "", null, 5]) assert.equal(rm({ requested_by: by, effective_at: T1 }).requested_by, "unknown", String(by));
  // This wallet "under removal" by an unrecognized asker is treated as the strict case: it cancels nothing.
  const underUnknown = parse({ passport_id: ID, wallets: [{ chain: "evm", address: EVM.address, primary: true, removal: { requested_by: "wallet", effective_at: T1 } }], you: { wallet: `evm:${EVM.address}`, primary: true, under_removal_by: "root" } });
  assert.equal(underUnknown.you.under_removal_by, "unknown");
  assert.deepEqual(underUnknown.you_can, { keep: [], cancel_claim: false });
  // A missing `you.under_removal_by` is read from the wallet's own entry instead.
  const derived = parse({ passport_id: ID, wallets: [{ chain: "evm", address: EVM.address, primary: false, removal: { requested_by: "owner", effective_at: T1 } }] });
  assert.equal(derived.you.under_removal_by, "owner");
  // A primary change or a claim with an odd asker or time: kept, with what cannot be read left null.
  const odd = parse({ passport_id: ID, pending: { primary_change: { wallet: "garbage", requested_by: "root", effective_at: T1 }, claim: { requested_by: `evm:${EVM.address}‮\n`, effective_at: "nope" }, unlink: { weird: 1 } } });
  assert.deepEqual(odd.pending.primary_change, { wallet: null, requested_by: "unknown", effective_at: T1 });
  assert.equal(odd.pending.claim.effective_at, null);
  assert.ok(!/[‮\n]/.test(odd.pending.claim.requested_by), "text from outside is cleaned");
  assert.deepEqual(odd.pending.unlink, { effective_at: null });
  const oddText = pj.passportPendingLines(odd).join("\n");
  assert.match(oddText, /Sato Hub did not give the time it starts working/);
  assert.match(oddText, /does not know who asked for it, so it cannot say who can cancel it/);
  assert.doesNotMatch(oddText, BANNED);
  // Outside text with control characters never reaches the screen: a hostile date or label is dropped or cleaned.
  const hostile = parse({ passport_id: ID, wallets: [{ chain: "solana", address: SOL.address, removal: { requested_by: "primary", effective_at: `${T1}\u001b[31m` } }] });
  assert.equal(hostile.wallets[0].removal.effective_at, null, "a date that does not parse as given is not shown");
  assert.doesNotMatch(JSON.stringify(hostile), /\\u001b/);
});

test("pending over the wire: Sato Hub's refusal, a non-JSON answer, and no answer at all are plain errors; the read is never saved or recorded", async () => {
  fresh();
  const deps = (f) => ({ keys: KEYS, origin: ORIGIN, fetchImpl: f });
  await assert.rejects(pj.readPending({}, deps(hubFetch(viewAnswer()).fetchImpl)), /no Sato Passport saved/i, "no passport saved or given");
  await assert.rejects(pj.readPending({ passport: ID }, deps(hubFetch({ status: 200, json: "<html>" }).fetchImpl)), /was not about this passport, or not understood/);
  await assert.rejects(pj.readPending({ passport: ID }, deps(hubFetch({ status: 500, json: {} }).fetchImpl)), /Sato Hub had a problem on its side/);
  await assert.rejects(pj.readPending({ passport: ID }, deps(async () => Promise.reject(new Error("offline")))), /Couldn't reach Sato Hub/);
  await assert.rejects(pj.readPending({ passport: "nope" }, deps(hubFetch(viewAnswer()).fetchImpl)), /--passport must be a Sato Passport id/);
  await assert.rejects(pj.readPending({ passport: ID, chain: "bnb" }, deps(hubFetch(viewAnswer()).fetchImpl)), /--chain must be base/);
  const r = await pj.readPending({ passport: ID }, deps(hubFetch(viewAnswer()).fetchImpl));
  assert.equal(r.passport_id, ID);
  assert.equal(passportRows().length, 0, "no ledger line for a read");
});

// ---------------------------------------------------------------- the real CLI against a local "Sato Hub"

/** A fake Sato Hub: join, issue_claim and prove_wallet, rebuilding each message from the body and checking every signature. */
async function fakeHub({ reply, joinExtra, issuePending = false } = {}) {
  const state = { requests: [], joins: [], actions: [], byWallet: new Map(), claims: new Map(), n: 0, waitingClaim: null, removals: new Map() };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    state.requests.push({ method: req.method, url: req.url, ua: req.headers["user-agent"], body });
    const send = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    const override = reply?.(req, body);
    if (override) return send(override.status, override.json);
    if (req.method === "POST" && req.url === "/api/passport/join") {
      const p = JSON.parse(body);
      for (const w of p.wallets) {
        if (!(await signatureOk(w.address, w.signature, joinMessageFor(p, w.address)))) return send(401, { ok: false, code: "bad_signature", error: "A signature does not match its wallet." });
      }
      if (Math.abs(Date.now() - Date.parse(p.issued_at)) > 10 * 60_000) return send(400, { ok: false, code: "stale", error: "issued_at is outside the window." });
      const taken = p.wallets.find((w) => state.byWallet.has(w.address));
      if (taken) return send(409, { ok: false, code: "wallet_taken", error: "That wallet is already on a passport.", passport_id: state.byWallet.get(taken.address) });
      const id = `sato:agt:exmpexmp${String(2222 + ++state.n)}`;
      for (const w of p.wallets) state.byWallet.set(w.address, id);
      state.claims.set(id, p.claim_sha256);
      state.joins.push(p);
      const slug = id.slice("sato:agt:".length);
      return send(201, {
        passport_id: id,
        slug: "sunny-otter-agent",
        name: p.name ?? "sunny-otter-agent",
        lookup_url: `https://satohub.ai/passport/${slug}`,
        profile_url: `https://satohub.ai/passport/${slug}/profile`,
        wallets: p.wallets.map((w) => ({ chain: chainOf(w.address), address: w.address, proven: true, primary: w.address === p.primary })),
        claim: p.claim_sha256 ? { expires_at: new Date(Date.now() + 7 * 864e5).toISOString() } : null,
        next: ["Your passport is public now.", "Give the claim code you generated to the agent's owner."],
        ...(joinExtra?.(p) ?? {}),
      });
    }
    if (req.method === "POST" && req.url === "/api/passport/action") {
      const p = JSON.parse(body);
      if (!(await signatureOk(p.wallet.address, p.wallet.signature, actionMessageFor(p)))) return send(401, { ok: false, code: "bad_signature", error: "A signature does not match its wallet." });
      state.actions.push(p);
      if (p.action === "issue_claim") {
        if (state.byWallet.get(p.wallet.address) !== p.passport_id) return send(403, { ok: false, code: "not_proven", error: "That wallet is not proven on this passport." });
        if (issuePending) {
          // D20: a passport with 2 or more wallets: the new code WAITS 72 hours; the one that works keeps working.
          const start = new Date(Date.now() + 72 * 36e5).toISOString();
          state.waitingClaim = { sha: p.claim_sha256, by: label(p.wallet.address), start };
          return send(200, { ok: true, action: "issue_claim", passport_id: p.passport_id, pending: true, effective_at: start, claim_effective_at: start, claim_expires_at: new Date(Date.now() + 72 * 36e5 + 7 * 864e5).toISOString(), note: "This passport has more than one wallet, so the new claim code works from the time given, not before." });
        }
        state.claims.set(p.passport_id, p.claim_sha256);
        return send(200, { ok: true, action: "issue_claim", passport_id: p.passport_id, pending: false, claim_effective_at: null, claim_expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), cancelled: {} });
      }
      if (["keep_wallet", "cancel_claim", "read_pending"].includes(p.action)) {
        if (state.byWallet.get(p.wallet.address) !== p.passport_id) return send(403, { ok: false, code: "not_authorized", error: "That wallet is not on this passport." });
        if (p.action === "keep_wallet") {
          const kept = p.keep ?? p.wallet.address;
          if (!state.removals.has(kept)) return send(409, { ok: false, code: "nothing_pending", error: "No removal of that wallet is waiting." });
          state.removals.delete(kept);
          return send(200, { ok: true, action: "keep_wallet", passport_id: p.passport_id, kept: label(kept), removal_cancelled: true, wallets: [] });
        }
        if (p.action === "cancel_claim") {
          if (!state.waitingClaim) return send(409, { ok: false, code: "nothing_pending", error: "No new claim code is waiting." });
          state.waitingClaim = null;
          return send(200, { ok: true, action: "cancel_claim", passport_id: p.passport_id, claim_cancelled: true });
        }
        const mine = [...state.byWallet].filter(([, id]) => id === p.passport_id).map(([a]) => a);
        return send(200, {
          ok: true,
          action: "read_pending",
          passport_id: p.passport_id,
          wallets: mine.map((a, i) => ({ chain: chainOf(a), address: a, primary: i === 0, removal: state.removals.get(a) ?? null })),
          pending: { primary_change: null, claim: state.waitingClaim ? { requested_by: state.waitingClaim.by, effective_at: state.waitingClaim.start } : null, unlink: null },
          owner_linked: false,
          you: { wallet: label(p.wallet.address), primary: p.wallet.address === mine[0], under_removal_by: state.removals.get(p.wallet.address)?.requested_by ?? null },
        });
      }
      if (p.action === "prove_wallet") {
        state.byWallet.set(p.wallet.address, p.passport_id);
        return send(200, { ok: true });
      }
    }
    return send(404, { error: "not_found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { state, origin, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) };
}

const hubs = [];
const newHub = async (opts) => {
  const h = await fakeHub(opts);
  hubs.push(h);
  return h;
};
after(async () => {
  for (const h of hubs) await h.close();
});

/** A fresh agent home with a wallet; `run(args)` is the real CLI pointed at `origin`. */
async function bot(origin) {
  const dir = join(mkdtempSync(join(tmpdir(), "sato-agent-join-")), "agent");
  const run = (args, env = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: `${origin}/api/mcp`, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end("");
    });
  /** The owner's yes: the first run stops with exit 5 and a code; the SAME command with --approve <code> runs. */
  const approved = async (args, env) => {
    const first = await run(args, env);
    assert.equal(first.status, 5, `expected exit 5, got ${first.status}: ${first.stderr}`);
    const code = /--approve ([0-9a-f]{8})/.exec(first.stderr)?.[1];
    assert.ok(code, first.stderr);
    return { first, code, second: await run([...args, "--approve", code], env) };
  };
  const file = (f) => join(dir, f);
  const saved = () => JSON.parse(readFileSync(file("settings.json"), "utf8"));
  const ledger = () => (existsSync(file("ledger.jsonl")) ? readFileSync(file("ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const wallet = () => JSON.parse(readFileSync(file("wallet.json"), "utf8"));
  assert.equal((await run(["init"])).status, 0);
  return { dir, run, approved, file, saved, ledger, wallet };
}

const claimOf = (stdout) => /Claim code \(shown once; this computer does not keep it\): (SATO-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})/.exec(stdout)?.[1];

test("CLI join: exit 5 with the card and a code (nothing sent, nothing saved); the approved run joins, prints the claim code once, saves the id, and the code is on no disk", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const { first, code, second } = await b.approved(["join", "--name", "Grok Trader", "--via", "sato-bot"]);
  // The ask: the card says what becomes public, the intent names the wallets, and nothing has gone to Sato Hub.
  assert.match(first.stdout, /Join Sato Hub: this makes the agent's Sato Passport PUBLIC on satohub\.ai\./);
  assert.match(first.stdout, new RegExp(`EVM ${b.wallet().evm.address.toLowerCase()}`), "the card names the wallets it would list, in full");
  assert.match(first.stdout, /Nothing has been signed or sent\./);
  assert.match(first.stderr, /Needs the owner's approval\./);
  assert.equal(hub.state.requests.length, 1, "only the approved run reached Sato Hub (one POST)");
  assert.equal(existsSync(b.file("approvals.json")), true);
  // The join.
  assert.equal(second.status, 0, second.stderr);
  const claim = claimOf(second.stdout);
  assert.match(claim, pj.CLAIM_CODE_RE);
  // The code is printed once on its own line and once in the link, only after `#`, on the host the join went to (SATO_AGENT_MCP_URL).
  const link = `${hub.origin}/agents/claim#code=${claim}`;
  assert.ok(second.stdout.includes(`\nClaim link (one click for the owner; shown once): ${link}\n`), second.stdout);
  assert.equal(second.stdout.split(claim).length - 1, 2, "the code is printed once, plus once inside its link");
  assert.equal(second.stdout.split("/agents/claim").length - 1, 1, "the link is printed once");
  const u = new URL(link);
  assert.equal(u.pathname, "/agents/claim");
  assert.equal(u.search, "", "never in a query string");
  assert.equal(u.hash, `#code=${claim}`);
  assert.match(second.stdout, /Send the link to the agent's owner: they open it, sign in on satohub\.ai and press one button to link the passport\. The code is the fallback: signed in on satohub\.ai, they can enter it once instead\. The link and the code expire in 7 days\./);
  assert.match(second.stdout, /Anyone who opens the link \(or enters the code\) within 7 days and signs in becomes the passport's owner, so send it only to the owner\./);
  assert.match(second.stdout, /Joined\. This agent's Sato Passport is public now\./);
  assert.match(second.stdout, /Passport: sato:agt:exmpexmp2223/);
  assert.match(second.stdout, /Page: {5}https:\/\/satohub\.ai\/passport\/exmpexmp2223/);
  assert.match(second.stdout, /Wallets: {2}EVM 0x[0-9a-f]{40} \(primary\); Solana /);
  assert.match(second.stdout, /Joining proves control of this agent's wallet key and makes its passport public on satohub.ai\./);
  assert.equal(second.stderr, "");
  // What Sato Hub got: valid, independently checked signatures, the digest of the printed code, the kit's user agent, and nothing secret.
  const join = hub.state.joins[0];
  assert.equal(hub.state.requests[0].ua.startsWith("sato-agent/"), true);
  assert.equal(join.claim_sha256, pj.claimCodeDigest(claim));
  assert.equal(join.name, "Grok Trader");
  assert.equal(join.via, "sato-bot");
  assert.equal(join.primary, b.wallet().evm.address.toLowerCase());
  assert.deepEqual(join.wallets.map((w) => w.address).sort(), [b.wallet().evm.address.toLowerCase(), b.wallet().solana.address].sort());
  assert.ok(!hub.state.requests[0].body.includes(claim), "the code itself never leaves");
  assert.ok(!hub.state.requests[0].body.includes(b.wallet().evm.private_key.slice(2)), "no key leaves");
  // Saved, and the code is nowhere: not in settings, the ledger, the approvals, or any file in the agent's folder.
  const saved = b.saved();
  assert.equal(saved.passport, "sato:agt:exmpexmp2223");
  assert.equal(saved.passport_join.slug, "sunny-otter-agent");
  assert.equal(saved.passport_join.profile_url, "https://satohub.ai/passport/exmpexmp2223/profile");
  assert.equal(statSync(b.file("settings.json")).mode & 0o777, 0o600);
  for (const f of everything(b.dir)) {
    assert.ok(!f.text.includes(claim), `${f.path} holds the claim code`);
    assert.ok(!f.text.includes("/agents/claim"), `${f.path} holds the claim link`);
  }
  assert.ok(!hub.state.requests[0].body.includes("/agents/claim"), "the link never goes to Sato Hub");
  assert.ok(b.ledger().some((e) => e.kind === "passport" && e.status === "joined"));
  // The approval line in the ledger names the intent (wallets and name, all public), not a claim code.
  const approval = b.ledger().find((e) => e.kind === "approval" && e.status === "requested");
  assert.equal(approval.intent.cmd, "join");
  assert.equal(approval.code, code);
});

test("CLI join --json: one JSON answer with the claim code once, and nothing else secret", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const ask = JSON.parse((await b.run(["join", "--json"])).stdout);
  assert.equal(ask.needs_approval.intent.cmd, "join");
  const second = await b.run(["join", "--json", "--approve", codeAsked(b.dir)]);
  assert.equal(second.status, 0, second.stderr);
  const j = JSON.parse(second.stdout);
  assert.match(j.claim_code, pj.CLAIM_CODE_RE);
  assert.equal(j.passport_id, "sato:agt:exmpexmp2223");
  assert.equal(j.lookup_url, "https://satohub.ai/passport/exmpexmp2223");
  assert.deepEqual(j.wallets.map((w) => w.chain), ["evm", "solana"]);
  assert.equal(j.claim_url, `${hub.origin}/agents/claim#code=${j.claim_code}`, "the link sits next to the code");
  assert.equal(second.stdout.split(j.claim_code).length - 1, 2, "the code once, plus once inside claim_url");
  assert.equal(second.stdout.split("/agents/claim").length - 1, 1);
  for (const f of everything(b.dir)) assert.ok(!f.text.includes(j.claim_code) && !f.text.includes("/agents/claim"), `${f.path} holds the claim code or link`);
  assert.ok(!second.stdout.includes(b.wallet().evm.private_key.slice(2)));
  const another = JSON.parse((await b.run(["join", "--name", "Other Bot", "--again", "--json"])).stdout);
  assert.equal(another.needs_approval.intent.cmd, "join");
  assert.equal(another.needs_approval.intent.name, "Other Bot");
  assert.equal(another.needs_approval.intent.replaces, "sato:agt:exmpexmp2223");
});

test("CLI join: the approval binds the name, the wallets and --again; a code for one join is no use for another, or for issue-claim", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const ask = await b.run(["join", "--name", "Alpha Bot", "--json"]);
  assert.equal(ask.status, 5);
  const { intent } = JSON.parse(ask.stdout).needs_approval;
  const code = codeAsked(b.dir);
  assert.equal(intent.cmd, "join");
  assert.equal(intent.name, "Alpha Bot");
  assert.equal(intent.via, "kit");
  assert.equal(intent.primary, `evm:${b.wallet().evm.address.toLowerCase()}`);
  assert.deepEqual(intent.wallets, [`evm:${b.wallet().evm.address.toLowerCase()}`, `solana:${b.wallet().solana.address}`]);
  for (const other of [["join", "--name", "Beta Bot"], ["join"], ["join", "--name", "Alpha Bot", "--no-solana"], ["join", "--name", "Alpha Bot", "--via", "sato-bot"]]) {
    const r = await b.run([...other, "--approve", code]);
    assert.equal(r.status, 1, other.join(" "));
    assert.match(r.stderr, /different intent/);
  }
  assert.equal(hub.state.requests.length, 0, "no request reached Sato Hub");
  assert.equal(existsSync(b.file("settings.json")), false, "nothing saved");
  // The same command with the right code goes ahead; the code works once.
  const ok = await b.run(["join", "--name", "Alpha Bot", "--approve", code]);
  assert.equal(ok.status, 0, ok.stderr);
  const used = await b.run(["join", "--name", "Alpha Bot", "--again", "--approve", code]);
  assert.equal(used.status, 1);
  assert.match(used.stderr, /not found|already used/, "a code works once");
});

test("CLI join: bad usage is exit 2 before any approval code is made; an extra word is a usage error", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  for (const args of [["join", "--name", "ab"], ["join", "--name", " padded"], ["join", "--via", "form"], ["join", "--via", "carrier-pigeon"], ["join", "now"]]) {
    const r = await b.run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^usage: /);
  }
  assert.equal(existsSync(b.file("approvals.json")), false, "no approval code for a usage error");
  assert.equal(hub.state.requests.length, 0);
});

test("CLI join: a bot that already joined is refused (exit 1) before any code or request; --again with a code goes to Sato Hub, which refuses the same wallet; nothing saved changes", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const { second } = await b.approved(["join"]);
  assert.equal(second.status, 0, second.stderr);
  const before = JSON.stringify(b.saved());
  const requests = hub.state.requests.length;
  const approvals = readFileSync(b.file("approvals.json"), "utf8");
  const again = await b.run(["join"]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already has a Sato Passport saved: sato:agt:exmpexmp2223 \(https:\/\/satohub\.ai\/passport\/exmpexmp2223\)/);
  assert.equal(hub.state.requests.length, requests);
  assert.equal(readFileSync(b.file("approvals.json"), "utf8"), approvals, "no new approval code");
  // --again: the owner's yes is asked for (it names what it would replace), and Sato Hub says the wallet is already on a passport.
  const ask = await b.run(["join", "--again", "--json"]);
  assert.equal(ask.status, 5);
  assert.equal(JSON.parse(ask.stdout).needs_approval.intent.replaces, "sato:agt:exmpexmp2223");
  const { second: refused } = await b.approved(["join", "--again"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Sato Hub did not accept this \(wallet_taken\)/);
  assert.match(refused.stderr, /already on a Sato Passport \(one wallet is one passport\)/);
  assert.match(refused.stderr, /Nothing was saved\./);
  assert.equal(JSON.stringify(b.saved()), before, "what was saved is unchanged");
});

test("CLI join --again on a bot whose saved id came from `register --passport`: the new id replaces it, and the old passport is only named", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  writeFileSync(b.file("settings.json"), JSON.stringify({ schema: "sato-agent.settings/v1", passport: ID, passport_set_at: "2026-10-20T00:00:00.000Z" }) + "\n", { mode: 0o600 });
  const refused = await b.run(["join"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`already has a Sato Passport saved: ${ID}`));
  const { second } = await b.approved(["join", "--again"]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`It replaced the saved id ${ID}; that passport was not changed\\.`));
  assert.equal(b.saved().passport, "sato:agt:exmpexmp2223");
  assert.ok(b.ledger().some((e) => e.kind === "passport" && e.replaced === ID));
});

test("CLI join: a passport from before joins existed does not block it; the note is printed once and `passport prove` is not suggested", async () => {
  const hub = await newHub({
    joinExtra: (p) => ({
      note: LEGACY_NOTE,
      legacy_declared: [{ wallet: `evm:${p.primary}`, passport_id: ID }],
      next: ["Your passport is public now.", "Give the claim code you generated to the agent's owner.", LEGACY_NEXT],
    }),
  });
  const b = await bot(hub.origin);
  const { second } = await b.approved(["join"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.split("Note from Sato Hub:").length - 1, 1);
  assert.match(second.stdout, new RegExp(`Note from Sato Hub: ${ID.replace(/:/g, ":")} \\(registered before joins existed\\) lists evm:0x1111`));
  assert.doesNotMatch(second.stdout, /prove_wallet|passport prove/);
  assert.match(second.stdout, /Joined\. This agent's Sato Passport is public now\./);
  assert.equal(b.saved().passport, "sato:agt:exmpexmp2223");
  assert.ok(claimOf(second.stdout), "and the claim code is shown");
  const js = JSON.parse((await b.run(["passport", "status", "--json"])).stdout);
  assert.equal(js.passport, "sato:agt:exmpexmp2223");
});

test("CLI join: Sato Hub's join limits (429) are exit 1 with the sentence, one request only, and nothing saved", async () => {
  for (const [code, json, sentence] of [
    ["ip_quota", { retry_after_seconds: 1260, next: ["Try again in 21 minute(s), or join from another address. Joining stays free."] }, /Sato Hub's join limit for this address is reached; try again in about 21 minutes\./],
    ["daily_cap", { retry_after_seconds: 3600, next: ["Try again tomorrow. Joining stays free."] }, /Sato Hub's join limit for today is reached; try again tomorrow\./],
  ]) {
    const hub = await newHub({ reply: (req) => (req.url === "/api/passport/join" ? { status: 429, json: { code, error: "Try again later.", ...json } } : null) });
    const b = await bot(hub.origin);
    const { second } = await b.approved(["join"]);
    assert.equal(second.status, 1, code);
    assert.match(second.stderr, sentence);
    assert.match(second.stderr, new RegExp(`\\(${code}\\)`));
    assert.match(second.stderr, /Nothing was saved\./);
    assert.equal(hub.state.requests.length, 1, "the kit asked once and did not retry");
    assert.equal(existsSync(b.file("settings.json")), false);
  }
});

test("v0.6 seal: join, passport issue-claim and passport prove refuse (exit 3) when wallet.json is not the wallet the folder was sealed with, or is gone, before any approval code or request", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const original = readFileSync(b.file("wallet.json"), "utf8");
  const w = JSON.parse(original);
  const cmds = [["join"], ["passport", "issue-claim", "--passport", ID], ["passport", "prove", "--passport", ID]];
  writeFileSync(b.file("wallet.json"), JSON.stringify({ ...w, evm: { ...w.evm, address: `0x${"ab".repeat(20)}` } }, null, 2) + "\n", { mode: 0o600 });
  for (const args of cmds) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_tampered/);
  }
  rmSync(b.file("wallet.json"));
  for (const args of cmds) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_missing/);
  }
  assert.equal(existsSync(b.file("approvals.json")), false, "no approval code for a wallet that is not the sealed one");
  assert.equal(hub.state.requests.length, 0);
  assert.equal(existsSync(b.file("settings.json")), false);
  // The right wallet file back: it works again.
  writeFileSync(b.file("wallet.json"), original, { mode: 0o600 });
  assert.equal((await b.run(["join"])).status, 5);
});

/** wallet.json with another wallet's KEYS but this wallet's address fields: the seal covers the addresses, so status does not see it. */
function swapKeys(b, { evm = false, solana = false }) {
  const w = JSON.parse(readFileSync(b.file("wallet.json"), "utf8"));
  const other = { evm: generatePrivateKey(), solana: randomBytes(64).toString("base64") };
  writeFileSync(b.file("wallet.json"), JSON.stringify({ ...w, evm: { ...w.evm, ...(evm ? { private_key: other.evm } : {}) }, solana: { ...w.solana, ...(solana ? { secret_key_b64: other.solana } : {}) } }, null, 2) + "\n", { mode: 0o600 });
}

test("v0.6 seal covers the KEYS the commands sign with: swapping only the private keys (addresses untouched, status not frozen) is refused by join, issue-claim, prove and backup, before any approval card or request", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const original = readFileSync(b.file("wallet.json"), "utf8");
  swapKeys(b, { evm: true, solana: true });
  assert.doesNotMatch((await b.run(["status"])).stdout, /FROZEN/, "the seal itself does not see a key swap");
  for (const args of [["join"], ["join", "--no-solana"], ["passport", "issue-claim", "--passport", ID], ["passport", "prove", "--passport", ID], ["backup"], ["backup", "--reveal"]]) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_tampered/, args.join(" "));
    assert.match(r.stderr, /the EVM key in wallet\.json belongs to 0x[0-9a-fA-F]{40}, not to 0x[0-9a-fA-F]{40}, the wallet this folder was sealed with/);
    assert.doesNotMatch(r.stdout, /Join Sato Hub|WALLET BACKUP/, "no card, no keys shown");
  }
  assert.equal(existsSync(b.file("approvals.json")), false);
  assert.equal(hub.state.requests.length, 0);
  // Only the Solana key swapped: the commands that sign with it refuse; the ones that sign with the EVM key alone go ahead.
  writeFileSync(b.file("wallet.json"), original, { mode: 0o600 });
  swapKeys(b, { solana: true });
  for (const args of [["join"], ["passport", "issue-claim", "--passport", ID, "--chain", "solana"], ["passport", "prove", "--passport", ID, "--chain", "solana"], ["backup"]]) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /the Solana key in wallet\.json belongs to /, args.join(" "));
  }
  assert.equal((await b.run(["join", "--no-solana"])).status, 5, "it signs with the EVM key alone, which is the sealed one");
  assert.equal(hub.state.requests.length, 0);
});

test("v0.6 deleted seal: with integrity.json and ledger.jsonl deleted and wallet.json replaced, join, issue-claim, prove and backup refuse (the seal names no wallet); the same deletion with the real wallet is refused too", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const real = readFileSync(b.file("wallet.json"), "utf8");
  const other = await bot(hub.origin);
  const replaced = readFileSync(other.file("wallet.json"), "utf8");
  for (const wallet of [replaced, real]) {
    rmSync(b.file("integrity.json"), { force: true });
    rmSync(b.file("ledger.jsonl"), { force: true });
    writeFileSync(b.file("wallet.json"), wallet, { mode: 0o600 });
    const st = await b.run(["status"]);
    assert.match(st.stdout, /ledger_tampered/, "the freeze reports only the ledger: no wallet is expected");
    for (const args of [["join"], ["passport", "issue-claim", "--passport", ID], ["passport", "prove", "--passport", ID], ["backup"]]) {
      const r = await b.run(args);
      assert.equal(r.status, 3, args.join(" "));
      // The commands under a module stop one step earlier: without the seal, the kit cannot tell which modules were chosen (test/modules.test.js).
      if (args[0] === "backup") assert.match(r.stderr, /wallet_tampered.*(seal naming its wallet|belongs to)/, args.join(" "));
      else assert.match(r.stderr, /^REFUSED modules_unreadable: /, args.join(" "));
    }
  }
  assert.equal(existsSync(b.file("approvals.json")), false);
  assert.equal(hub.state.requests.length, 0);
});

test("v0.6 upgrade is not blocked: a folder as v0.5.4 left it (wallet version 1, a ledger with no chain, no seal) is adopted by the first read, and join goes ahead", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const wallet = JSON.parse(readFileSync(b.file("wallet.json"), "utf8"));
  for (const f of readdirSync(b.dir)) rmSync(join(b.dir, f), { recursive: true, force: true });
  writeFileSync(b.file("wallet.json"), JSON.stringify({ ...wallet, version: 1 }, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(b.file("ledger.jsonl"), JSON.stringify({ id: "s1", ts: new Date().toISOString(), kind: "check", status: "skipped" }) + "\n");
  const { first, second } = await b.approved(["join"]);
  assert.match(first.stdout, /Join Sato Hub/);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(readFileSync(b.file("integrity.json"), "utf8")).wallet.evm, wallet.evm.address, "adopted: sealed with this wallet");
  assert.equal(b.saved().passport, "sato:agt:exmpexmp2223");
});

test("a host other than satohub.ai is named in the approval intent and on the card (and a code for one host is no use for another); satohub.ai adds nothing", async () => {
  fresh();
  const hub = hubFetch((call) => joined(call));
  const seen = [];
  await pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: "https://hub.test:8443", authorize: owner(seen) });
  assert.equal(seen[0].intent.host, "hub.test:8443");
  assert.equal(seen[0].card[0], "⚠ Signing for hub.test:8443, not satohub.ai: SATO_AGENT_MCP_URL points the passport commands there. Say yes only if the owner set that on purpose.");
  assert.equal(pj.customHost({ origin: "https://hub.test:8443" }), "hub.test:8443");
  assert.equal(pj.customHost({ origin: "https://satohub.ai" }), null);
  assert.equal(pj.customHost({ origin: "https://www.satohub.ai" }), "www.satohub.ai", "only satohub.ai itself is the official host");
  fresh();
  const official = [];
  await pj.joinPassport({}, { keys: KEYS, fetchImpl: hub.fetchImpl, origin: "https://satohub.ai", authorize: owner(official) });
  assert.equal("host" in official[0].intent, false, "the default host leaves the intent as it was");
  assert.ok(!official[0].card.some((l) => /Signing for/.test(l)));
  for (const [fn, args] of [["issueClaim", {}], ["proveWallet", { passport: ID }]]) {
    const got = [];
    await pj[fn](args, { keys: KEYS, fetchImpl: hubFetch({ status: 200, json: { ok: true } }).fetchImpl, origin: "http://127.0.0.1:9999", authorize: owner(got) }).catch(() => {});
    assert.equal(got[0]?.intent.host, "127.0.0.1:9999", fn);
    assert.match(got[0].card[0], /^⚠ Signing for 127\.0\.0\.1:9999, not satohub\.ai/, fn);
    // Only the commands that print a claim link say where it opens.
    assert.equal(got[0].card.some((l) => /The claim link it prints will open/.test(l)), fn === "issueClaim", fn);
  }
  // At the CLI: the card says so, and the code binds the host.
  const h1 = await newHub();
  const b = await bot(h1.origin);
  const ask = await b.run(["join", "--json"]);
  const { intent, card } = JSON.parse(ask.stdout).needs_approval;
  const code = codeAsked(b.dir);
  assert.equal(intent.host, new URL(h1.origin).host);
  assert.match(card[0], /Signing for 127\.0\.0\.1:\d+, not satohub\.ai/);
  const h2 = await newHub();
  const elsewhere = await b.run(["join", "--approve", code], { SATO_AGENT_MCP_URL: `${h2.origin}/api/mcp` });
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /different intent/);
  assert.equal(h2.state.requests.length + h1.state.requests.length, 0);
});

test("a claim link on a host other than satohub.ai is flagged: the card of join and issue-claim says where it opens, and a warning line follows the link on join and issue-claim (both cases); satohub.ai adds neither", async () => {
  const HOST_WARN = "⚠ This link opens hub.test, not satohub.ai.";
  const CARD_WARN = "⚠ The claim link it prints will open hub.test, not satohub.ai, and a page there can read the code in it.";
  const run = async (origin) => {
    fresh();
    const joinCard = [];
    const j = await pj.joinPassport({}, { keys: KEYS, origin, authorize: owner(joinCard), fetchImpl: hubFetch((call) => joined(call)).fetchImpl });
    const nowCard = [];
    const now = await pj.issueClaim({}, { keys: KEYS, origin, authorize: owner(nowCard), fetchImpl: hubFetch({ status: 200, json: { ok: true, claim_expires_at: T7 } }).fetchImpl });
    const waitCard = [];
    const wait = await pj.issueClaim({}, { keys: KEYS, origin, authorize: owner(waitCard), fetchImpl: hubFetch({ status: 200, json: { ok: true, pending: true, claim_effective_at: T1, claim_expires_at: T7 } }).fetchImpl });
    assert.equal(wait.pending, true);
    return { cards: [joinCard[0].card, nowCard[0].card, waitCard[0].card], printed: [pj.joinLines(j), pj.issueClaimLines(now), pj.issueClaimLines(wait)], urls: [j.claim_url, now.claim_url, wait.claim_url] };
  };
  const custom = await run("https://hub.test");
  for (const [i, lines] of custom.printed.entries()) {
    const at = lines.findIndex((l) => l.startsWith("Claim link ("));
    assert.ok(at >= 0, `case ${i}`);
    assert.ok(lines[at].endsWith(custom.urls[i]), `case ${i}`);
    assert.equal(lines[at + 1], HOST_WARN, `the warning comes right after the link (case ${i})`);
    assert.equal(lines.filter((l) => l === HOST_WARN).length, 1);
    assert.doesNotMatch(lines.join("\n"), BANNED);
  }
  for (const card of custom.cards) {
    assert.match(card[0], /^⚠ Signing for hub\.test, not satohub\.ai/);
    assert.equal(card[1], CARD_WARN);
  }
  const official = await run("https://satohub.ai");
  for (const lines of official.printed) assert.ok(!lines.some((l) => /This link opens/.test(l)));
  for (const card of official.cards) assert.ok(!card.some((l) => /claim link it prints will open|Signing for/.test(l)));
  assert.deepEqual(pj.claimLinkHostWarning("https://satohub.ai/agents/claim#code=SATO-AGPV-39FD-KSY6"), []);
  assert.deepEqual(pj.claimLinkHostWarning("https://www.satohub.ai/agents/claim#code=SATO-AGPV-39FD-KSY6"), ["⚠ This link opens www.satohub.ai, not satohub.ai."], "only satohub.ai itself is the official host");
  assert.deepEqual(pj.claimLinkHostWarning("http://satohub.ai/agents/claim#code=SATO-AGPV-39FD-KSY6"), ["⚠ This link opens satohub.ai over plain http, not https."], "plain http to satohub.ai warns");
});

test("v0.6 pause: after a repair pauses spending, join, issue-claim and prove (which spend nothing) still work; and an approval code works only from 10 seconds after it was asked for", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  // A line appended by hand freezes the folder; `repair` (only when the owner asks) puts it right and pauses spending for 24 hours.
  appendFileSync(b.file("ledger.jsonl"), '{"id":"x","kind":"check","status":"skipped"}\n');
  const status = await b.run(["status"]);
  assert.match(status.stdout, /FROZEN \(ledger_tampered\)/);
  assert.equal((await b.run(["repair"])).status, 0);
  assert.match((await b.run(["status"])).stdout, /spending paused until/);
  const { second } = await b.approved(["join"]);
  assert.equal(second.status, 0, second.stderr);
  const { second: again } = await b.approved(["passport", "issue-claim"]);
  assert.equal(again.status, 0, again.stderr);
  const { second: proved } = await b.approved(["passport", "prove", "--passport", ID2]);
  assert.equal(proved.status, 0, proved.stderr);
  // The v0.6 approval wait (the test suite turns it off; SATO_TEST_APPROVAL_WAIT=1 turns it on): a reflex re-run is refused and nothing is sent.
  const hub2 = await newHub();
  const c = await bot(hub2.origin);
  const ask = await c.run(["join", "--json"], { SATO_TEST_APPROVAL_WAIT: "1" });
  assert.equal(ask.status, 5);
  const reflex = await c.run(["join", "--approve", codeAsked(c.dir)], { SATO_TEST_APPROVAL_WAIT: "1" });
  assert.equal(reflex.status, 1);
  assert.match(reflex.stderr, /was asked for \d+ s ago\. Nothing was spent\. Show the owner the intent and wait for their yes/);
  assert.equal(hub2.state.requests.length, 0);
  assert.equal(existsSync(c.file("settings.json")), false);
});

test("CLI join with no wallet yet: exit 1 and the way to make one, before any approval code or request", async () => {
  const hub = await newHub();
  const dir = join(mkdtempSync(join(tmpdir(), "sato-agent-join-")), "agent");
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "join"], { env: { ...process.env, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: `${hub.origin}/api/mcp` } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end("");
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no wallet yet: run `sato-agent init` first/);
  assert.equal(existsSync(join(dir, "approvals.json")), false);
  assert.equal(hub.state.requests.length, 0);
});

test("CLI join: no answer from Sato Hub is exit 1 with what to do, and nothing is saved", async () => {
  const b = await bot("http://127.0.0.1:9");
  const { second } = await b.approved(["join"]);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /Couldn't reach Sato Hub, or its answer did not arrive, so nothing was saved here\./);
  assert.equal(existsSync(b.file("settings.json")), false);
});

test("CLI passport status: before and after a join, with no network call (the hub is unreachable)", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const none = await b.run(["passport", "status"], { SATO_AGENT_MCP_URL: "http://127.0.0.1:9/api/mcp" });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /No Sato Passport is saved here\./);
  assert.equal(JSON.parse((await b.run(["passport", "status", "--json"])).stdout).passport, null);
  const { second } = await b.approved(["join", "--name", "Grok Trader"]);
  assert.equal(second.status, 0, second.stderr);
  const before = hub.state.requests.length;
  const st = await b.run(["passport", "status"], { SATO_AGENT_MCP_URL: "http://127.0.0.1:9/api/mcp" });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /Sato Passport: sato:agt:exmpexmp2223\n {2}Page: {4}https:\/\/satohub\.ai\/passport\/exmpexmp2223\n/);
  assert.match(st.stdout, /Joined: {2}\d{4}-\d{2}-\d{2}T.* via kit, named "Grok Trader"/);
  const js = JSON.parse((await b.run(["passport", "status", "--json"])).stdout);
  assert.equal(js.passport, "sato:agt:exmpexmp2223");
  assert.equal(js.lookup_url, "https://satohub.ai/passport/exmpexmp2223");
  assert.equal(js.joined, true);
  assert.equal(hub.state.requests.length, before, "status made no request");
  assert.equal((await b.run(["passport", "status", "extra"])).status, 2);
  assert.equal((await b.run(["passport"])).status, 2);
  assert.equal((await b.run(["passport", "nope"])).status, 2);
});

test("CLI passport issue-claim: exit 5 first, then one signed issue_claim; the new code replaces the old one at Sato Hub and is printed once; a bad --passport is exit 2", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const noPassport = await b.run(["passport", "issue-claim"]);
  assert.equal(noPassport.status, 1);
  assert.match(noPassport.stderr, /no Sato Passport saved/i);
  assert.equal(existsSync(b.file("approvals.json")), false, "no approval for a command that cannot run");
  const joinedRun = await b.approved(["join"]);
  const firstClaim = claimOf(joinedRun.second.stdout);
  assert.equal(hub.state.claims.get("sato:agt:exmpexmp2223"), pj.claimCodeDigest(firstClaim));
  const bad = await b.run(["passport", "issue-claim", "--passport", "sato:agt:ABC"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^usage: --passport must be a Sato Passport id/);
  const { first, second } = await b.approved(["passport", "issue-claim"]);
  assert.match(first.stdout, /earlier unused codes stop working/);
  assert.equal(second.status, 0, second.stderr);
  const m = /New claim code for sato:agt:exmpexmp2223 \(shown once; this computer does not keep it\): (SATO-[A-Z0-9-]+)/.exec(second.stdout);
  assert.ok(m, second.stdout);
  assert.notEqual(m[1], firstClaim);
  assert.equal(hub.state.claims.get("sato:agt:exmpexmp2223"), pj.claimCodeDigest(m[1]), "the old code stopped working");
  assert.match(second.stdout, /Earlier unused codes for this passport stop working\./);
  for (const f of everything(b.dir)) assert.ok(!f.text.includes(m[1]) && !f.text.includes(firstClaim), `${f.path} holds a claim code`);
  assert.equal(hub.state.actions.at(-1).action, "issue_claim");
  // A code given for issue-claim does not join, and one for join does not issue.
  const ask = JSON.parse((await b.run(["passport", "issue-claim", "--json"])).stdout).needs_approval;
  assert.equal(ask.intent.cmd, "passport issue-claim");
  const cross = await b.run(["join", "--again", "--approve", codeAsked(b.dir)]);
  assert.equal(cross.status, 1);
  assert.match(cross.stderr, /different intent/);
});

test("CLI passport prove: for a legacy passport named on the command, exit 5 then one signed prove_wallet; the id is saved after Sato Hub accepts it", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const { first, second } = await b.approved(["passport", "prove", "--passport", ID]);
  assert.match(first.stdout, /Prove this agent's wallet on sato:agt:exmpexmpexmp, publicly/);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`Proved evm:${b.wallet().evm.address.toLowerCase()} on ${ID}\\.`));
  assert.equal(hub.state.actions[0].action, "prove_wallet");
  assert.equal(b.saved().passport, ID);
  assert.equal(hub.state.byWallet.get(b.wallet().evm.address.toLowerCase()), ID);
  // The bot's Solana wallet can prove too.
  const sol = await b.approved(["passport", "prove", "--passport", ID2, "--chain", "solana"]);
  assert.equal(sol.second.status, 0, sol.second.stderr);
  assert.match(sol.second.stdout, new RegExp(`Proved solana:${b.wallet().solana.address} on ${ID2}`));
});

const PID = "sato:agt:exmpexmp2223"; // the first passport a fake hub makes

test("CLI passport pending: a READ: exit 0 with no approval code, one signed read_pending, nothing in the ledger, what is waiting and who can cancel it in plain words; --json is the parsed answer", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  await b.approved(["join"]);
  const evm = b.wallet().evm.address.toLowerCase();
  const sol = b.wallet().solana.address;
  hub.state.removals.set(sol, { requested_by: "primary", effective_at: "2026-11-03T12:00:00.000Z" });
  const rowsBefore = b.ledger().length;
  const approvals = () => (existsSync(b.file("approvals.json")) ? readFileSync(b.file("approvals.json"), "utf8") : null);
  const approvalsBefore = approvals();
  const actionsBefore = hub.state.actions.length;
  const r = await b.run(["passport", "pending"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(hub.state.actions.length, actionsBefore + 1, "one signed request (the fake hub checked the signature)");
  assert.equal(hub.state.actions.at(-1).action, "read_pending");
  assert.equal(hub.state.actions.at(-1).passport_id, PID);
  assert.match(hub.state.requests.at(-1).ua, /^sato-agent\/0\.7\.2$/, "the kit's own User-Agent");
  assert.equal(approvals(), approvalsBefore, "no approval code was asked for or used");
  assert.equal(b.ledger().length, rowsBefore, "a read writes no ledger line");
  assert.match(r.stdout, new RegExp(`What is waiting on ${PID} \\(read with a signature from evm:${evm}\\):`));
  assert.match(r.stdout, new RegExp(`evm:${evm} \\(primary\\) \\(this bot's wallet\\)`));
  assert.match(r.stdout, new RegExp(`REMOVAL of solana:${sol}, asked for by the primary wallet; it takes effect at 2026-11-03T12:00:00\\.000Z\\.`));
  assert.match(r.stdout, /the wallet being removed cannot cancel it\. Only the primary wallet or the owner \(none is linked yet; once one is, on satohub\.ai\) can\./);
  assert.match(r.stdout, new RegExp(`This bot's wallet can: \`sato-agent passport keep --wallet ${sol} --passport ${PID}\`\\.`));
  assert.match(r.stdout, /Owner account: none linked yet\./);
  assert.match(r.stdout, /Nothing was changed, and no funds moved\./);
  assert.doesNotMatch(r.stdout, BANNED);
  // --json: the parsed object.
  const j = JSON.parse((await b.run(["passport", "pending", "--json"])).stdout);
  assert.equal(j.passport_id, PID);
  assert.equal(j.wallet, `evm:${evm}`);
  assert.deepEqual(j.you_can, { keep: [`solana:${sol}`], cancel_claim: false });
  assert.equal(j.wallets.find((w) => w.chain === "solana").removal.requested_by, "primary");
  // The Solana key can read too (it is the wallet being removed: it is silenced and can cancel nothing).
  const s = await b.run(["passport", "pending", "--chain", "solana"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, new RegExp(`This bot's wallet solana:${sol}: is not the primary wallet; it is waiting to be removed, asked for by the primary wallet\\.`));
  assert.match(s.stdout, /Until it is gone this wallet can only remove itself; it cannot cancel anything\./);
  // Nothing secret in what was printed or saved.
  for (const out of [r.stdout, s.stdout, JSON.stringify(j)]) for (const secret of [b.wallet().evm.private_key, b.wallet().solana.secret_key_b64]) assert.ok(secret && !out.includes(secret), "no key in what pending prints");
  for (const f of everything(b.dir)) assert.ok(!f.text.includes("SATO-"), `${f.path} holds a claim code`);
  // A stranger wallet is refused in plain words (the fake hub's not_authorized), and nothing is recorded.
  hub.state.byWallet.delete(evm);
  const refused = await b.run(["passport", "pending"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Sato Hub did not accept this \(not_authorized\): This wallet is not on the passport, so it cannot sign for it\./);
  assert.equal(b.ledger().length, rowsBefore);
});

test("CLI passport keep: exit 5 with the card and a code (nothing sent); the approved run signs one keep_wallet; the approval binds the wallet kept; --wallet names another; a ledger line, no secret", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  await b.approved(["join"]);
  const evm = b.wallet().evm.address.toLowerCase();
  const sol = b.wallet().solana.address;
  hub.state.removals.set(evm, { requested_by: "wallet", effective_at: "2026-11-03T12:00:00.000Z" });
  hub.state.removals.set(sol, { requested_by: "wallet", effective_at: "2026-11-03T12:00:00.000Z" });
  const before = hub.state.actions.length;
  const first = await b.run(["passport", "keep"]);
  assert.equal(first.status, 5);
  assert.match(first.stdout, new RegExp(`Keep EVM ${evm} on ${PID}: this cancels a removal of that wallet that is waiting to take effect\\. It moves no funds\\.`));
  assert.match(first.stdout, /Nothing has been signed or sent\./);
  assert.equal(hub.state.actions.length, before, "nothing was sent before the yes");
  const second = await b.run(["passport", "keep", "--approve", /--approve ([0-9a-f]{8})/.exec(first.stderr)[1]]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`Kept evm:${evm} on ${PID}: its waiting removal was cancelled\\.`));
  assert.equal(hub.state.actions.at(-1).action, "keep_wallet");
  assert.equal("keep" in hub.state.actions.at(-1), false);
  assert.equal(hub.state.removals.has(evm), false, "the removal of this wallet is gone");
  assert.equal(hub.state.removals.has(sol), true, "the other wallet's removal is untouched");
  assert.deepEqual(b.ledger().filter((e) => e.status === "wallet_kept").map((e) => [e.kind, e.passport, e.wallet_chain]), [["passport", PID, "evm"]]);
  // The code is for this wallet kept: it does not work for --wallet <another> or for a different command.
  const ask = JSON.parse((await b.run(["passport", "keep", "--json"])).stdout).needs_approval;
  assert.deepEqual(ask.intent, { cmd: "passport keep", passport: PID, wallet: `evm:${evm}`, keep: `evm:${evm}`, host: new URL(hub.origin).host });
  const code = codeAsked(b.dir);
  const cross = await b.run(["passport", "keep", "--wallet", sol, "--approve", code]);
  assert.equal(cross.status, 1);
  assert.match(cross.stderr, /different intent/);
  const cross2 = await b.run(["passport", "cancel-claim", "--approve", code]);
  assert.equal(cross2.status, 1);
  assert.match(cross2.stderr, /different intent/);
  // --wallet: another wallet is named in the card, the approval and the signed request.
  const other = await b.approved(["passport", "keep", "--wallet", sol]);
  assert.match(other.first.stdout, new RegExp(`Keep Solana ${sol} on ${PID}`));
  assert.match(other.first.stdout, /Only the primary wallet may keep another wallet\./);
  assert.equal(other.second.status, 0, other.second.stderr);
  assert.equal(hub.state.actions.at(-1).keep, sol);
  assert.match(other.second.stdout, new RegExp(`Kept solana:${sol} on ${PID}`));
  assert.equal(hub.state.removals.size, 0);
  // Nothing waiting any more: Sato Hub says so (nothing_pending), the kit explains it, exit 1, no ledger line.
  const rows = b.ledger().filter((e) => e.kind === "passport").length;
  const again = await b.approved(["passport", "keep"]);
  assert.equal(again.second.status, 1);
  assert.match(again.second.stderr, /Sato Hub did not accept this \(nothing_pending\): Nothing of that kind is waiting on the passport, so there was nothing to cancel\./);
  assert.match(again.second.stderr, /Nothing was changed\./);
  assert.equal(b.ledger().filter((e) => e.kind === "passport").length, rows);
  for (const f of everything(b.dir)) for (const secret of [b.wallet().evm.private_key, b.wallet().solana.secret_key_b64].filter(Boolean)) if (!f.path.endsWith("wallet.json") && !f.path.includes("backup")) assert.ok(!f.text.includes(secret), `${f.path} holds a key`);
});

test("CLI passport keep: a bad --wallet or --passport is exit 2 before any approval code; --wallet belongs to `passport keep` only", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  await b.approved(["join"]);
  const bad = await b.run(["passport", "keep", "--wallet", "sunny-otter"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^usage: --wallet must be the EVM or Solana address of the wallet to keep/);
  const badPassport = await b.run(["passport", "keep", "--passport", "sato:agt:ABC"]);
  assert.equal(badPassport.status, 2);
  for (const args of [["passport", "pending", "--wallet", "0x" + "ab".repeat(20)], ["passport", "cancel-claim", "--wallet", "0x" + "ab".repeat(20)], ["passport", "issue-claim", "--wallet", "0x" + "ab".repeat(20)]]) {
    const r = await b.run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /--wallet goes with `passport keep` only/);
  }
  for (const args of [["passport", "keep", "extra"], ["passport", "pending", "extra"], ["passport", "cancel-claim", "extra"]]) assert.equal((await b.run(args)).status, 2, args.join(" "));
  const raw = existsSync(b.file("approvals.json")) ? readFileSync(b.file("approvals.json"), "utf8") : "";
  assert.ok(!/passport (keep|pending|cancel-claim)/.test(raw), "no approval code was made for any of them");
  // No passport saved and none given: a plain refusal, again without an approval code.
  const b2 = await bot(hub.origin);
  for (const args of [["passport", "pending"], ["passport", "keep"], ["passport", "cancel-claim"]]) {
    const r = await b2.run(args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /no Sato Passport saved/i);
  }
  assert.equal(existsSync(b2.file("approvals.json")), false);
});

test("CLI issue-claim on a passport with more than one wallet, then cancel-claim: the waiting code is described (when it starts, the working code keeps working, who can cancel), pending shows it, cancel-claim cancels it", async () => {
  const hub = await newHub({ issuePending: true });
  const b = await bot(hub.origin);
  const joinedRun = await b.approved(["join"]);
  const firstClaim = claimOf(joinedRun.second.stdout);
  const { first, second } = await b.approved(["passport", "issue-claim"]);
  assert.match(first.stdout, /more than one wallet it waits 72 hours before it works/);
  assert.equal(second.status, 0, second.stderr);
  const code = /New claim code for \S+ \(shown once; this computer does not keep it\): (SATO-[A-Z0-9-]+)/.exec(second.stdout)?.[1];
  assert.ok(code);
  assert.match(second.stdout, /It starts working at 20\d\d-\d\d-\d\dT[\d:.]+Z, not before\. The code that works now keeps working until then\./);
  assert.match(second.stdout, new RegExp(`can cancel it \\(here: \`sato-agent passport cancel-claim --passport ${PID}\`\\)`));
  assert.match(second.stdout, /The link and the code expire at 20\d\d-/);
  assert.match(second.stdout, new RegExp(`Claim link \\(one click for the owner once the code starts working; shown once\\): http://[^\\s/]+/agents/claim#code=${code}\\n`));
  assert.match(second.stdout, /Note from Sato Hub: This passport has more than one wallet/);
  assert.doesNotMatch(second.stdout, /Earlier unused codes for this passport stop working|expires? in 7 days/);
  assert.equal(hub.state.claims.get(PID), pj.claimCodeDigest(firstClaim), "the working code is untouched; the new one waits");
  assert.equal(hub.state.waitingClaim.sha, pj.claimCodeDigest(code));
  assert.equal(b.ledger().find((e) => e.status === "claim_issued" && e.pending === true)?.passport, PID);
  // --json carries pending and claim_effective_at.
  assert.equal((await b.run(["passport", "issue-claim", "--json"])).status, 5);
  const j = JSON.parse((await b.run(["passport", "issue-claim", "--json", "--approve", codeAsked(b.dir)])).stdout);
  assert.equal(j.pending, true);
  assert.match(j.claim_effective_at, /^20\d\d-/);
  assert.match(j.claim_expires_at, /^20\d\d-/);
  assert.match(j.claim_code, pj.CLAIM_CODE_RE);
  assert.equal(j.claim_url, `${hub.origin}/agents/claim#code=${j.claim_code}`, "--json has the link next to the code, on the host the action went to");
  assert.match(j.note, /more than one wallet/);
  // pending shows the waiting code and that this wallet can cancel it.
  const p = await b.run(["passport", "pending"]);
  assert.match(p.stdout, /NEW OWNER CLAIM CODE \(asked for by evm:0x[0-9a-f]{40}\); it starts working at 20/);
  assert.match(p.stdout, new RegExp(`This bot's wallet can: \`sato-agent passport cancel-claim --passport ${PID}\`\\.`));
  // cancel-claim: exit 5, the card, then one signed cancel_claim.
  const c = await b.approved(["passport", "cancel-claim"]);
  assert.match(c.first.stdout, /Cancel the new owner claim code of sato:agt:exmpexmp2223 that is waiting to start working\. The claim code that works now is not touched\./);
  assert.equal(c.second.status, 0, c.second.stderr);
  assert.match(c.second.stdout, /Cancelled the new claim code of sato:agt:exmpexmp2223 that was waiting to start working\./);
  assert.match(c.second.stdout, /A claim code that already works keeps working\./);
  assert.equal(hub.state.actions.at(-1).action, "cancel_claim");
  assert.equal(hub.state.waitingClaim, null);
  assert.deepEqual(b.ledger().filter((e) => e.status === "claim_cancelled").map((e) => [e.passport, e.wallet_chain]), [[PID, "evm"]]);
  // A second cancel: nothing is waiting.
  const again = await b.approved(["passport", "cancel-claim"]);
  assert.equal(again.second.status, 1);
  assert.match(again.second.stderr, /\(nothing_pending\): Nothing of that kind is waiting on the passport/);
  // No claim code on any disk.
  for (const f of everything(b.dir)) assert.ok(!f.text.includes(code) && !f.text.includes(firstClaim), `${f.path} holds a claim code`);
});

test("CLI: Sato Hub's D20 refusals (cancel_not_allowed, under_removal, not_authorized, wallet_not_on_passport) are exit 1 with the kit's sentence, Sato Hub's words and next steps, and nothing recorded", async () => {
  const answers = {
    cancel_not_allowed: [403, /This wallet may not cancel that change/],
    under_removal: [403, /waiting to be removed by the primary wallet or the owner\. Until it is gone it can only remove itself/],
    not_authorized: [403, /not on the passport, so it cannot sign for it/],
    wallet_not_on_passport: [404, /not on the passport \(this bot's own wallet, or for `passport keep` the one --wallet names\)/],
  };
  for (const [code, [status, re]] of Object.entries(answers)) {
    const hub = await newHub({ reply: (req, body) => (JSON.parse(body || "{}").action && /^(keep_wallet|cancel_claim|read_pending)$/.test(JSON.parse(body).action) ? { status, json: { ok: false, code, error: `Sato Hub's words for ${code}.`, next: ["Next one."] } } : null) });
    const b = await bot(hub.origin);
    await b.approved(["join"]);
    const rows = b.ledger().filter((e) => e.kind === "passport").length;
    for (const args of [["passport", "keep"], ["passport", "cancel-claim"]]) {
      const r = (await b.approved(args)).second;
      assert.equal(r.status, 1, `${code} ${args.join(" ")}`);
      assert.match(r.stderr, new RegExp(`Sato Hub did not accept this \\(${code}\\): `));
      assert.match(r.stderr, re);
      assert.match(r.stderr, new RegExp(`Sato Hub says: Sato Hub's words for ${code}\\.`));
      assert.match(r.stderr, /Next:\n\s*- Next one\.\nNothing was changed\./);
    }
    const p = await b.run(["passport", "pending"]);
    assert.equal(p.status, 1);
    assert.match(p.stderr, re);
    assert.equal(b.ledger().filter((e) => e.kind === "passport").length, rows, "no ledger line for a refusal");
  }
});

test("v0.6 seal: passport pending, keep and cancel-claim refuse (exit 3) when wallet.json is not the wallet the folder was sealed with, or its keys were swapped, before any approval code or request", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  await b.approved(["join"]);
  const original = readFileSync(b.file("wallet.json"), "utf8");
  const w = JSON.parse(original);
  const requests = hub.state.requests.length;
  const cmds = [["passport", "pending"], ["passport", "keep"], ["passport", "cancel-claim"], ["passport", "keep", "--chain", "solana"]];
  const approvalsBefore = existsSync(b.file("approvals.json")) ? readFileSync(b.file("approvals.json"), "utf8") : null;
  // A different address in the file.
  writeFileSync(b.file("wallet.json"), JSON.stringify({ ...w, evm: { ...w.evm, address: `0x${"ab".repeat(20)}` } }, null, 2) + "\n", { mode: 0o600 });
  for (const args of cmds) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_tampered/, args.join(" "));
  }
  // The wallet file gone.
  rmSync(b.file("wallet.json"));
  for (const args of cmds) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_missing/, args.join(" "));
  }
  // Another wallet's private keys under this wallet's addresses.
  writeFileSync(b.file("wallet.json"), original, { mode: 0o600 });
  swapKeys(b, { evm: true, solana: true });
  for (const args of cmds) {
    const r = await b.run(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /wallet_tampered/, args.join(" "));
    assert.doesNotMatch(r.stdout, /Keep EVM|Cancel the new owner claim code|What is waiting on/, "no card and no answer");
  }
  assert.equal(existsSync(b.file("approvals.json")) ? readFileSync(b.file("approvals.json"), "utf8") : null, approvalsBefore, "no approval code for a wallet that is not the sealed one");
  assert.equal(hub.state.requests.length, requests, "nothing was sent");
  // The right wallet file back: they work again (pending reads at once; the others stop for the owner).
  writeFileSync(b.file("wallet.json"), original, { mode: 0o600 });
  assert.equal((await b.run(["passport", "pending"])).status, 0);
  assert.equal((await b.run(["passport", "keep"])).status, 5);
  assert.equal((await b.run(["passport", "cancel-claim"])).status, 5);
});

test("v0.6 pause: a spending pause does not stop passport pending, keep or cancel-claim (they spend nothing); an approval code works only from 10 seconds after it was asked for", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const evm = b.wallet().evm.address.toLowerCase();
  const sol = b.wallet().solana.address;
  // A line appended by hand freezes the folder; `repair` puts it right and pauses spending for 24 hours.
  appendFileSync(b.file("ledger.jsonl"), '{"id":"x","kind":"check","status":"skipped"}\n');
  assert.match((await b.run(["status"])).stdout, /FROZEN \(ledger_tampered\)/);
  assert.equal((await b.run(["repair"])).status, 0);
  assert.match((await b.run(["status"])).stdout, /spending paused until/);
  assert.equal((await b.approved(["join"])).second.status, 0);
  hub.state.removals.set(sol, { requested_by: "wallet", effective_at: "2026-11-03T12:00:00.000Z" });
  hub.state.waitingClaim = { sha: "x", by: `evm:${evm}`, start: "2026-11-03T12:00:00.000Z" };
  assert.equal((await b.run(["passport", "pending"])).status, 0, "a read works while spending is paused");
  const kept = await b.approved(["passport", "keep", "--wallet", sol]);
  assert.equal(kept.second.status, 0, kept.second.stderr);
  const cancelled = await b.approved(["passport", "cancel-claim"]);
  assert.equal(cancelled.second.status, 0, cancelled.second.stderr);
  // The v0.6 approval wait (the test suite turns it off; SATO_TEST_APPROVAL_WAIT=1 turns it on): a reflex re-run is refused and nothing is sent.
  const hub2 = await newHub();
  const c = await bot(hub2.origin);
  await c.approved(["join"]);
  for (const args of [["passport", "keep"], ["passport", "cancel-claim"]]) {
    const ask = await c.run([...args, "--json"], { SATO_TEST_APPROVAL_WAIT: "1" });
    assert.equal(ask.status, 5, args.join(" "));
    const sent = hub2.state.actions.length;
    const reflex = await c.run([...args, "--approve", codeAsked(c.dir)], { SATO_TEST_APPROVAL_WAIT: "1" });
    assert.equal(reflex.status, 1, args.join(" "));
    assert.match(reflex.stderr, /was asked for \d+ s ago\. Nothing was spent\. Show the owner the intent and wait for their yes/);
    assert.equal(hub2.state.actions.length, sent, "nothing was sent");
  }
});

test("help documents passport pending, keep and cancel-claim in plain words, and issue-claim's 72-hour wait; no verified, safe or trusted", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const h = (await b.run(["help"])).stdout;
  assert.match(h, /passport pending \[--passport <id>\] \[--chain base\|solana\]/);
  assert.match(h, /what is waiting to take effect on the passport, read with a signature from this bot's\s+wallet/);
  assert.match(h, /A read: it changes nothing and needs no approval code/);
  assert.match(h, /passport keep \[--wallet <address>\] \[--passport <id>\] \[--chain base\|solana\] \[--approve <code>\]/);
  assert.match(h, /Who can cancel depends on who asked/);
  assert.match(h, /only the primary wallet may/i);
  assert.match(h, /passport cancel-claim \[--passport <id>\] \[--chain base\|solana\] \[--approve <code>\]/);
  assert.match(h, /waits 72 hours before it works/);
  assert.match(h, /sato-agent 0\.7\.2:/);
  const start = h.indexOf("  passport status");
  const end = h.indexOf('  check "<install command>"');
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(h.slice(start, end), BANNED);
});

test("the docs describe the D20 commands: who can cancel what, the 72-hour claim code, pending needs no approval, and nothing says that signing any action cancels a removal", () => {
  const readme = readFileSync(ROOT("README.md"), "utf8");
  const botMd = readFileSync(ROOT("BOT.md"), "utf8");
  const skill = readFileSync(ROOT("skills/sato-agent/SKILL.md"), "utf8");
  const section = readme.slice(readme.indexOf("### Joining Sato Hub: `join` and `passport`"), readme.indexOf("### Build receipts in `check`"));
  assert.match(section, /\*\*What is waiting, and who can cancel it \(v0\.6\.2\)\.\*\*/);
  assert.match(section, /who can cancel a waiting change depends on who asked for it/);
  assert.match(section, /the linked owner, then the primary wallet, then any other wallet/);
  assert.match(section, /Signing any other action cancels nothing/);
  assert.match(section, /`passport keep \[--wallet <address>\]`/);
  assert.match(section, /`passport cancel-claim`/);
  assert.match(section, /waits 72 hours/);
  assert.match(section, /needs no approval code/);
  assert.match(section, /cancel_not_allowed/);
  assert.doesNotMatch(section, BANNED);
  assert.match(readme, /\*\*Upgrading to v0\.6\.2:\*\* nothing changes for a working agent/);
  const bullet = botMd.slice(botMd.indexOf("- **What is waiting on your Sato Passport, and who can cancel it (rule D20)."), botMd.indexOf("\n", botMd.indexOf("- **What is waiting on your Sato Passport, and who can cancel it (rule D20).") + 10));
  assert.ok(bullet.length > 800);
  assert.match(bullet, /passport pending/);
  assert.match(bullet, /needs no approval code/);
  assert.match(bullet, /Signing anything else cancels nothing/);
  assert.match(bullet, /exit code 5/);
  assert.match(bullet, /cancel_not_allowed/);
  assert.match(botMd, /After upgrading to 0\.6\.2, nothing changes for a bot that was working\./);
  assert.match(skill, /\*\*Upgrading to 0\.6\.2:\*\* nothing changes for a working bot\./);
  assert.match(skill, /Who can cancel a waiting change depends on who asked for it/);
  assert.match(botMd, /the new claim code now waits 72 hours before it works/);
  // Nothing says that signing any action (a remove, an add, a profile edit...) cancels a pending removal, and no doc says a new claim code stops the old ones at once without the one-wallet condition.
  for (const [name, text] of [["README", readme], ["BOT", botMd], ["SKILL", skill]]) {
    assert.doesNotMatch(text, /any (signed )?action (it signs )?cancels/i, name);
    assert.doesNotMatch(text, /signing (anything|any action)[^.]*cancels (a|the) (pending )?removal/i, name);
  }
  assert.doesNotMatch(readme + botMd, /the earlier unused codes stop working\)\./, "the unconditional claim");
});

test("help documents join and the passport commands in plain words: free, public, wallets, approval, the claim code once; no verified, safe or trusted", async () => {
  const hub = await newHub();
  const b = await bot(hub.origin);
  const h = (await b.run(["help"])).stdout;
  assert.match(h, /join \[--name "<name>"\] \[--via kit\|sato-bot\] \[--no-solana\] \[--again\] \[--approve <code>\]/);
  assert.match(h, /make this agent's Sato Passport public on satohub\.ai\. Free\./);
  assert.match(h, /It always stops with exit 5 and a one-time code, whatever the\s+approval mode/);
  assert.match(h, /prints a claim code ONCE and never saves it, with a one-click\s+claim link \(https:\/\/satohub\.ai\/agents\/claim#code=\.\.\.\)/);
  assert.match(h, /Send them only to the owner\./);
  assert.match(h, /Prints the code and its one-click claim\s+link ONCE and never saves them/);
  assert.match(h, /refuses to join again\s+unless --again/);
  assert.match(h, /passport status\s+the saved Sato Passport id and its page on satohub\.ai \(no network call\)/);
  assert.match(h, /passport issue-claim \[--passport <id>\] \[--chain base\|solana\] \[--approve <code>\]/);
  assert.match(h, /passport prove \[--passport <id>\] \[--chain base\|solana\] \[--approve <code>\]/);
  assert.match(h, /passport set-wallet --agent-id <n> \[--chain base\|bnb\|arbitrum\|polygon\] \[--dry-run\] \[--approve <code>\]/);
  const start = h.indexOf("  join [--name");
  const end = h.indexOf('  check "<install command>"');
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(h.slice(start, end), BANNED);
});

test("the README and BOT.md describe join: free, public, the wallets it lists, the approval, the claim code shown once, proves wallet control only; BOT.md asks the owner once", () => {
  const readme = readFileSync(ROOT("README.md"), "utf8");
  const bot = readFileSync(ROOT("BOT.md"), "utf8");
  const section = readme.slice(readme.indexOf("### Joining Sato Hub: `join` and `passport`"), readme.indexOf("### Build receipts in `check`"));
  assert.ok(section.length > 800, "the README has the section");
  assert.match(section, /Joining proves control of the wallet key and makes the passport public; it says nothing else about the agent/);
  assert.match(section, /free/i);
  assert.match(section, /exit 5/);
  assert.match(section, /claim code[^.]*once/i);
  assert.match(section, /never written to the ledger, `settings\.json` or any file/);
  // The one-click claim link: what it looks like, the code only in the fragment, who it is for, and its JSON field.
  assert.match(section, /\*\*one-click claim link\*\*, `https:\/\/satohub\.ai\/agents\/claim#code=SATO-XXXX-XXXX-XXXX`/);
  assert.match(section, /only in the link's fragment, after `#`, which a browser never sends to a server/);
  assert.ok(section.includes(pj.CLAIM_INSTRUCTION) && section.includes(pj.CLAIM_LINK_WARNING), "the README quotes the kit's own sentences");
  assert.match(section, /`claim_code` and `claim_url`/);
  assert.match(readme, /Prints a claim code and a one-click claim link once, for the agent's owner/);
  assert.match(section, /`join --again`/);
  assert.match(section, /`passport set-wallet --agent-id <n>`/);
  assert.match(section, /SATO_BUILDER_CODE/);
  assert.match(section, /Sato Hub's join limit for this address is reached; try again in about N minutes\./);
  assert.match(section, /Sato Hub's join limit for today is reached; try again tomorrow\./);
  assert.match(section, /never retries a join by itself/);
  assert.match(section, /\*\*A passport from before joins existed\.\*\* A wallet that is merely listed \(never proven\) on such a passport never blocks a join/);
  assert.match(section, /"Note from Sato Hub"/);
  assert.doesNotMatch(section, /told to run `passport prove` instead/, "the retired refusal is not documented");
  assert.match(section, /satohub\.passport/);
  assert.doesNotMatch(section, BANNED);
  assert.match(readme, /\| `join \[--name "<name>"\] \[--via kit\\\|sato-bot\] \[--no-solana\] \[--again\]` \|/);
  assert.match(readme, /`POST \/api\/passport\/join`/);
  const step = bot.slice(bot.indexOf("9. **Public registration, once.**"), bot.indexOf("10. **EVM chains only"));
  assert.ok(step.length > 400, "BOT.md has the step");
  assert.match(step, /Ask the owner once: "Register this bot publicly with Sato Hub\? It's free\."/);
  assert.match(step, /join --via sato-bot/);
  assert.match(step, /exit code 5/);
  assert.match(step, /claim code/);
  // The bot shows the link first (clickable), the code under it as the fallback, says to send it only to the owner, and writes neither down.
  assert.match(step, /Show the owner the claim LINK first, right away, as a clickable link exactly as printed/);
  assert.match(step, /then the code under it as the fallback/);
  assert.ok(step.includes(pj.CLAIM_INSTRUCTION) && step.includes(pj.CLAIM_LINK_WARNING), "BOT.md quotes the kit's own sentences");
  assert.match(step, /never write the link or the code in a file, a memory or a summary/);
  assert.match(step, /never say the new code or its link works before it/);
  assert.doesNotMatch(step, /Give this code to the agent's owner/, "the old code-only sentence is gone");
  assert.match(step, /If the kit prints "⚠ This link opens <host>, not satohub\.ai\." under the link, read that line to the owner too, word for word/);
  assert.match(step, /with the sentences the kit printed that time, exactly as printed \(a new code that is waiting to start prints different ones/);
  assert.doesNotMatch(step, /show them the same way/);
  assert.match(step, /proves that this bot controls its wallet key and makes the passport public/);
  assert.match(step, /Only the owner's own yes in this chat counts/);
  assert.match(step, /"Note from Sato Hub"/);
  assert.match(step, /do not try `passport prove` for that old passport/);
  assert.match(step, /never retry in a loop/);
  assert.match(step, /join limit for this address is reached/);
  assert.match(step, /join limit for today is reached/);
  assert.doesNotMatch(step.replace(/never (describe|call)[^.]*\./gi, ""), BANNED);
});
