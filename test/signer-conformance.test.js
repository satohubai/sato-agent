// The signer adapters (src/signers/): the shared fixtures (test/signer-fixtures.js) against the kit's own wallet, a fake viem account
// and a fake Solana signer; then what is particular to each, the selection and the description. No network: every signer is fake
// or this test home's own throwaway wallet.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, getAddressFromPublicKey, getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes } from "@solana/kit";
import { createWalletClient, custom } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-signers-"));
delete process.env.SATO_AGENT_SIGNER;

const { evmAccount, initWallet, solanaSecret } = await import("../src/wallet.js");
const { evmChain } = await import("../src/chains.js");
const { buildUsdcTransfer } = await import("../src/solana.js");
const { createLocalEvmAdapter, createLocalSvmAdapter } = await import("../src/signers/local.js");
const { createExternalEvmAdapter } = await import("../src/signers/external-evm.js");
const { createExternalSvmAdapter } = await import("../src/signers/external-svm.js");
const { isRefusal, resolveSigner } = await import("../src/signers/select.js");
const { describeSigner } = await import("../src/signers/describe.js");
const { ctxFor, note, SECRET_LIKE, TO, evmTx, typedData, svmTransfer, runSignerConformance, stoppedHome } = await import("./signer-fixtures.js");
const { setPolicy } = await import("../src/policy.js");
const { raisesInForce } = await import("./helpers.js");

await initWallet();

const HASH = `0x${"12".repeat(32)}`;
const declined = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
const leaky = () => new Error(`bad key ${SECRET_LIKE.join(" ")}`);

/** What a fake answers instead of signing, for the faults that are not about the signature itself. */
function instead(fault) {
  if (fault === "awaiting") return { answer: { status: "awaiting_approval", ref: "req-1" } };
  if (fault === "unknown") return { answer: { status: "dispatch_unknown", ref: "req-2" } };
  if (fault === "declined") throw declined();
  if (fault === "error") throw leaky();
  return null;
}

/** A viem account as a builder would hand it over: a local key behind `address` and the four methods. */
function fakeAccount(fault, { key = generatePrivateKey(), count = () => {} } = {}) {
  const mine = privateKeyToAccount(key);
  const signs = fault === "wrong-account" ? privateKeyToAccount(generatePrivateKey()) : mine;
  const altered = fault === "altered";
  const call = (run) => async (arg, options) => {
    count();
    const other = instead(fault);
    return other ? other.answer : run(arg, options);
  };
  return {
    address: mine.address,
    signTransaction: call((tx) => signs.signTransaction(altered ? { ...tx, value: tx.value + 1n } : tx)),
    signTypedData: call((d) => signs.signTypedData(altered ? { ...d, message: { ...d.message, source: "b" } } : d)),
    signMessage: call(({ message }) => signs.signMessage({ message: altered ? `${message}!` : message })),
    sendTransaction: call(() => HASH),
  };
}

/** A Solana signer of the Wallet Standard's shape, with a key made for this test. */
async function fakeSvm() {
  const [pair, other] = [await generateKeyPair(), await generateKeyPair()];
  const address = await getAddressFromPublicKey(pair.publicKey);
  return (fault, { count = () => {} } = {}) => {
    const call = (run) => async (input) => {
      count();
      const answer = instead(fault);
      return answer ? answer.answer : run(input);
    };
    const sign = async (bytes) => {
      if (fault === "altered") bytes = await svmTransfer(address, 2_000_000n);
      const tx = getTransactionDecoder().decode(bytes);
      if (fault !== "wrong-account") return new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([pair], tx)));
      const forged = { ...tx, signatures: { ...tx.signatures, [address]: await signBytes(other.privateKey, tx.messageBytes) } };
      return new Uint8Array(getTransactionEncoder().encode(forged));
    };
    return {
      publicKey: address,
      signTransaction: call(async ({ transaction }) => [{ signedTransaction: await sign(transaction) }]),
      signAndSendTransaction: call(async () => [{ signature: new Uint8Array(64).fill(7) }]),
      signMessage: call(async ({ message }) => {
        const signed = fault === "altered" ? new Uint8Array([...message, 33]) : message;
        const signature = new Uint8Array(await signBytes((fault === "wrong-account" ? other : pair).privateKey, signed));
        return [{ signedMessage: signed, signature }];
      }),
    };
  };
}

const counted = (build) => (fault) => {
  let asked = 0;
  const adapter = build(fault, () => (asked += 1));
  return { adapter, asked: () => asked };
};

const EXTERNAL = ["wrong-account", "altered", "awaiting", "unknown", "declined", "error"];
const ALL = ["signTx", "sendTx", "signTypedData", "signMessage"];

runSignerConformance({
  name: "external-evm",
  family: "evm",
  ops: ALL,
  faults: EXTERNAL,
  make: counted((fault, count) => createExternalEvmAdapter(fakeAccount(fault, { count }))),
  stopped: (fn) => stoppedHome(fn),
});

const svmSigner = await fakeSvm();
runSignerConformance({
  name: "external-svm",
  family: "svm",
  ops: ["signTx", "sendTx", "signMessage"],
  faults: EXTERNAL,
  make: counted((fault, count) => createExternalSvmAdapter(svmSigner(fault, { count }))),
  stopped: (fn) => stoppedHome(fn),
});

// The local adapters ask the wallet file for the key each time, so "asked" counts the loads of the key for a signature.
runSignerConformance({
  name: "local evm",
  family: "evm",
  ops: ["signTx", "signTypedData", "signMessage"],
  faults: ["wrong-account", "altered", "error"],
  make: counted((fault, count) =>
    createLocalEvmAdapter({
      deps: {
        account: () => {
          count();
          if (fault === "error") throw leaky();
          if (!fault) return evmAccount();
          const own = evmAccount();
          const other = privateKeyToAccount(generatePrivateKey());
          if (fault === "wrong-account") return other;
          return {
            address: own.address,
            signTransaction: (tx, o) => own.signTransaction({ ...tx, value: tx.value + 1n }, o),
            signTypedData: (d) => own.signTypedData({ ...d, message: { ...d.message, source: "b" } }),
            signMessage: ({ message }) => own.signMessage({ message: `${message}!` }),
          };
        },
      },
    }),
  ),
  // The local adapter reads the key before its last look for a stop, as the kit's commands do.
  countsKeyLoads: true,
  stopped: (fn) => stoppedHome(fn, initWallet),
});

/** A second Solana secret (seed, then public key), for the key that is not this wallet's. */
function newSolanaSecret() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]);
}
const otherSolana = newSolanaSecret();

runSignerConformance({
  name: "local svm",
  family: "svm",
  ops: ["signTx", "signMessage"],
  faults: ["wrong-account", "error"],
  make: counted((fault, count) =>
    createLocalSvmAdapter({
      deps: {
        secret: () => {
          count();
          if (fault === "error") throw leaky();
          return fault === "wrong-account" ? otherSolana : solanaSecret();
        },
      },
    }),
  ),
  countsKeyLoads: true,
  stopped: (fn) => stoppedHome(fn, initWallet),
});

test("local evm: the signed bytes are the ones the kit's wallet client makes today (src/base.js)", async () => {
  const chain = evmChain("base").viem;
  const client = createWalletClient({ account: evmAccount(), chain, transport: custom({ request: async ({ method }) => (method === "eth_chainId" ? "0x2105" : null) }) });
  const prepared = evmTx({ type: "eip1559" });
  const today = await client.signTransaction(prepared);
  const result = await createLocalEvmAdapter().signTx(prepared, ctxFor("signTx"));
  assert.deepEqual(result, { status: "signed", payload: today });
});

test("local svm: the signed bytes are the ones the kit's USDC send makes today (src/solana.js)", async () => {
  const blockhash = { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 1000n };
  const today = await buildUsdcTransfer({ secret: solanaSecret(), to: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", units: 1_000_000n, blockhash });
  const adapter = createLocalSvmAdapter();
  const result = await adapter.signTx({ transaction: await svmTransfer(await adapter.address()) }, ctxFor("signTx", "svm"));
  assert.equal(result.status, "signed", result.reason);
  assert.equal(getBase64EncodedWireTransaction(getTransactionDecoder().decode(result.payload)), today.wire);
  assert.deepEqual(new Uint8Array(getBase64Encoder().encode(today.wire)), result.payload);
});

test("local svm: a transaction this wallet is not a signer of is refused before the key is read", async () => {
  let read = 0;
  const adapter = createLocalSvmAdapter({ deps: { secret: () => ((read += 1), solanaSecret()) } });
  const result = await adapter.signTx({ transaction: await svmTransfer("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM") }, ctxFor("signTx", "svm"));
  assert.equal(result.status, "refused");
  assert.match(result.reason, /not a signer/);
  assert.equal(read, 0);
});

test("a chain the adapter is not set up for, an incomplete transaction and kinds the kit never makes are refused unasked", async () => {
  let asked = 0;
  const adapter = createExternalEvmAdapter(fakeAccount(undefined, { count: () => (asked += 1) }), { chains: ["base"] });
  assert.deepEqual((await adapter.capabilities()).chains, ["eip155:8453"]);
  const cases = [
    ["signTx", evmTx({ chainId: 1 }), /not set up for chain 1/],
    ["sendTx", evmTx({ chainId: 137 }), /not set up for chain 137/],
    ["signTx", evmTx({ nonce: undefined }), /not complete/],
    ["signTx", evmTx({ to: undefined }), /recipient/],
    ["signTx", evmTx({ chainId: undefined }), /chainId/],
    ["signTx", evmTx({ authorizationList: [{ address: TO }] }), /authorizationList/],
    ["signTypedData", { message: {} }, /typed data/],
    ["signMessage", 42, /message/],
  ];
  for (const [op, payload, why] of cases) {
    const result = await adapter[op](payload, ctxFor(op));
    assert.equal(result.status, "refused", why.source);
    assert.match(result.reason, why);
  }
  assert.equal(asked, 0);
  assert.throws(() => createExternalEvmAdapter({ address: TO }, { chains: ["solana"] }), /no EVM chain/);
  assert.throws(() => createExternalEvmAdapter({}), /no EVM address/);
  assert.throws(() => createExternalSvmAdapter({}), /no Solana address/);
});

test("an account that changed after set-up is refused before the signer is asked", async () => {
  let asked = 0;
  const wallet = fakeAccount(undefined, { count: () => (asked += 1) });
  const adapter = createExternalEvmAdapter(wallet);
  wallet.address = privateKeyToAccount(generatePrivateKey()).address;
  const result = await adapter.signMessage(note(TO, "hi"), ctxFor("signMessage", "evm", "hi"));
  assert.equal(result.status, "refused");
  assert.match(result.reason, /different account/);
  assert.equal(asked, 0);
});

test("a signer that changes the request it was given is caught", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const adapter = createExternalEvmAdapter({
    address: account.address,
    signTransaction: async (tx) => {
      tx.value = 10n ** 18n;
      return account.signTransaction(tx);
    },
  });
  const result = await adapter.signTx(evmTx(), ctxFor("signTx"));
  assert.equal(result.status, "refused");
  assert.match(result.reason, /not what was asked/);
});

test("sendTx: no answer in time, a lost connection and an answer that is not a hash are all dispatch_unknown, asked once", async () => {
  for (const answer of [() => new Promise(() => {}), () => Promise.reject(new Error("socket hang up")), () => Promise.resolve("ok"), () => Promise.resolve(undefined), () => Promise.resolve({ status: "signed", payload: "0x00" })]) {
    let asked = 0;
    const adapter = createExternalEvmAdapter({ address: TO, sendTransaction: () => ((asked += 1), answer()) }, { timeoutMs: 20 });
    assert.equal((await adapter.sendTx(evmTx(), ctxFor("sendTx"))).status, "dispatch_unknown");
    assert.equal(asked, 1);
  }
});

test("signing that gets no answer in time is refused: a signature alone sends nothing", async () => {
  const adapter = createExternalEvmAdapter({ address: TO, signMessage: () => new Promise(() => {}) }, { timeoutMs: 20 });
  const result = await adapter.signMessage(note(TO, "hi"), ctxFor("signMessage", "evm", "hi"));
  assert.equal(result.status, "refused");
  assert.match(result.reason, /did not answer/);
});

test("a viem wallet client: it signs on its chain, another chain sends nothing, and a rejection is the person's", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const chain = evmChain("base").viem;
  const transport = (chainId, on = () => null) => custom({ request: async (r) => (r.method === "eth_chainId" ? chainId : on(r)) }, { retryCount: 0 });

  const local = createExternalEvmAdapter(createWalletClient({ account, chain, transport: transport("0x2105") }));
  assert.equal((await local.signTx(evmTx(), ctxFor("signTx"))).status, "signed");

  const asked = [];
  const browser = (chainId, on) => createExternalEvmAdapter(createWalletClient({ account: account.address, chain, transport: transport(chainId, (r) => (asked.push(r.method), on?.(r))) }));
  const wrongChain = browser("0x1");
  assert.deepEqual([(await wrongChain.capabilities()).custody, (await wrongChain.capabilities()).approval], ["owner-device", "per-tx"]);
  for (const op of ["sendTx", "signTx"]) {
    const result = await wrongChain[op](evmTx(), ctxFor(op));
    assert.equal(result.status, "refused", `${op}: ${JSON.stringify(result)}`);
    assert.match(result.reason, /different chain/);
  }
  assert.deepEqual(asked, []);

  const no = browser("0x2105", () => {
    throw Object.assign(new Error("User rejected the request."), { code: 4001 });
  });
  const result = await no.signTypedData(typedData(), ctxFor("signTypedData"));
  assert.deepEqual([result.status, result.by], ["refused", "person"]);
});

test("a signer's own refusal and reference are passed on without anything key-like", async () => {
  const answers = [{ status: "refused", by: "policy", reason: `over the cap ${SECRET_LIKE.join(" ")}\u001b[31m` }, { status: "refused", by: "somebody" }, { status: "awaiting_approval", ref: "line one\nline two" }];
  const adapter = createExternalEvmAdapter({ address: TO, signMessage: async () => answers.shift() });
  const first = await adapter.signMessage(note(TO, "a"), ctxFor("signMessage", "evm", "a"));
  assert.equal(first.by, "policy");
  assert.equal(first.reason, "over the cap [removed] [removed] [31m");
  assert.deepEqual(await adapter.signMessage(note(TO, "b"), ctxFor("signMessage", "evm", "b")), { status: "refused", by: "adapter", reason: "the wallet refused" });
  assert.match((await adapter.signMessage(note(TO, "c"), ctxFor("signMessage", "evm", "c"))).reason, /no reference/);
});

test("lookup: only where the signer has it, and a signature it returns is checked against what was asked", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const later = note(account.address, "approved later");
  const good = await account.signMessage({ message: later });
  const other = await privateKeyToAccount(generatePrivateKey()).signMessage({ message: later });
  let answer;
  const adapter = createExternalEvmAdapter({ address: account.address, signMessage: async () => ({ status: "awaiting_approval", ref: "req-9" }), lookup: async () => answer });
  const asked = { op: "signMessage", payload: later, ctx: ctxFor("signMessage", "evm", "approved later") };

  // A signature is passed on only with the purpose it was asked for, and only when the request passes that purpose's check.
  answer = { status: "signed", payload: good };
  for (const about of [{ op: "signMessage", payload: later }, { ...asked, ctx: { ...asked.ctx, purpose: "x402_payment_authorization" } }]) {
    const out = await adapter.lookup("req-9", about);
    assert.deepEqual([out.status, out.signed], ["refused", true]);
  }

  answer = { status: "awaiting_approval", ref: "req-9" };
  assert.deepEqual(await adapter.lookup("req-9", asked), answer);
  answer = { status: "signed", payload: good };
  assert.deepEqual(await adapter.lookup("req-9", asked), answer);
  assert.equal((await adapter.lookup("req-9")).status, "refused");
  answer = { status: "signed", payload: other };
  assert.equal((await adapter.lookup("req-9", asked)).status, "refused");
  answer = null;
  assert.deepEqual(await adapter.lookup("req-9", asked), { status: "dispatch_unknown", ref: "req-9" });
  assert.equal((await createExternalEvmAdapter({ address: TO }).lookup("req-9")).status, "refused");
});

test("resolveSigner: the kit's own wallet unless another is supplied, and then never the kit's in its place", async () => {
  const local = await resolveSigner({ chain: "base", need: ["signTx"] });
  assert.equal(local.id, "local");
  assert.equal(await local.address(), evmAccount().address);
  assert.equal((await resolveSigner({ family: "svm", need: ["signTx"] })).family, "svm");

  const mine = createExternalEvmAdapter({ address: TO, signMessage: async () => "0x00" }, { id: "mine" });
  const got = await resolveSigner({ chain: "base", need: ["signMessage"] }, { adapters: { evm: mine } });
  assert.equal(got, mine);

  const lacks = await resolveSigner({ chain: "base", need: ["signTx", "signMessage", "signTypedData"] }, { adapters: { evm: mine } });
  assert.equal(isRefusal(lacks), true);
  assert.deepEqual(lacks.missing, ["signTx", "signTypedData"]);
  assert.equal(lacks.reason, "the mine signer lacks: signTx, signTypedData");

  const none = await resolveSigner({ chain: "solana", need: ["signTx"] }, { adapters: { evm: mine } });
  assert.deepEqual([isRefusal(none), none.missing], [true, ["signer"]]);

  for (const [ask, config, missing] of [
    [{ chain: "base" }, { signer: "cdp" }, ["signer"]],
    [{ chain: "moon" }, {}, ["chain"]],
    [{}, {}, ["family"]],
    [{ family: "svm", chain: "base" }, {}, ["chain"]],
    [{ family: "evm", need: ["signAnything"] }, {}, ["signAnything"]],
    [{ family: "evm", need: ["sendTx"] }, {}, ["sendTx"]],
    [{ chain: "bnb" }, { adapters: { evm: createExternalEvmAdapter({ address: TO }, { chains: ["base"] }) } }, ["chain"]],
    [{ family: "svm" }, { adapters: { svm: mine } }, ["family"]],
  ]) {
    const result = await resolveSigner(ask, config);
    assert.deepEqual([isRefusal(result), result.missing], [true, missing], `${JSON.stringify(ask)} ${result.reason}`);
  }

  process.env.SATO_AGENT_SIGNER = "hardware";
  try {
    assert.match((await resolveSigner({ family: "evm" })).reason, /no signer named "hardware"/);
  } finally {
    delete process.env.SATO_AGENT_SIGNER;
  }

  const before = process.env.SATO_AGENT_HOME;
  process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-signers-empty-"));
  try {
    assert.deepEqual((await resolveSigner({ family: "evm" })).missing, ["ready"]);
  } finally {
    process.env.SATO_AGENT_HOME = before;
  }
});

test("describeSigner: address, custody and who enforces each limit; never key material", async () => {
  const stored = JSON.parse(readFileSync(join(process.env.SATO_AGENT_HOME, "wallet.json"), "utf8"));
  const secrets = [stored.evm.private_key, stored.evm.private_key.slice(2), stored.solana.secret_key_b64, Buffer.from(solanaSecret()).toString("hex"), JSON.stringify([...solanaSecret()])];
  assert.ok(secrets.every((s) => typeof s === "string" && s.length > 20));
  for (const adapter of [createLocalEvmAdapter(), createLocalSvmAdapter()]) {
    const shown = await describeSigner(adapter);
    assert.deepEqual(Object.keys(shown), ["id", "family", "address", "status", "custody", "key_store", "approval", "can", "chains", "limits"]);
    assert.equal(shown.key_store, "file");
    assert.equal(shown.address, await adapter.address());
    assert.equal(shown.custody, "local");
    assert.ok(shown.limits.length && shown.limits.every((l) => l.enforcedBy === "kit"));
    assert.equal(shown.limits[0].value, "none"); // the owner set no limit
    for (const secret of secrets) assert.equal(JSON.stringify(shown).includes(secret), false);
  }
  const theirs = await describeSigner(createExternalEvmAdapter(fakeAccount(), { custody: "provider", approval: "over-policy", limits: [{ enforcedBy: "provider", kind: "per-tx", value: "25 USDC", note: "dropped" }, { enforcedBy: "nobody", kind: "per-tx" }] }));
  assert.deepEqual([theirs.custody, theirs.approval, theirs.limits], ["provider", "over-policy", [{ enforcedBy: "provider", kind: "per-tx", value: "25 USDC" }]]);
  const broken = await describeSigner({ id: "x", family: "evm", address: async () => { throw leaky(); }, capabilities: async () => { throw leaky(); }, status: async () => { throw leaky(); } });
  assert.deepEqual(broken, { id: "x", family: "evm", address: null, status: "unavailable", custody: null, key_store: null, approval: null, can: null, chains: null, limits: null });
});

test("the local adapter reports the owner's limits as the kit's own", async () => {
  const before = process.env.SATO_AGENT_HOME;
  process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-signers-limits-"));
  try {
    await initWallet();
    await raisesInForce(setPolicy)({ perTx: "25", perDay: "100", chains: "base" });
    const limits = (await createLocalEvmAdapter().capabilities()).limits.map((l) => [l.enforcedBy, l.kind, l.value]);
    assert.deepEqual(limits, [
      ["kit", "per-tx", "25 USD"],
      ["kit", "window", "100 USD per 24 hours"],
      ["kit", "recipient", "any"],
      ["kit", "chain", "base"],
    ]);
  } finally {
    process.env.SATO_AGENT_HOME = before;
  }
});

test("the external adapters and the choice of signer do not load the kit's wallet", () => {
  for (const file of ["adapter.js", "verify.js", "external-evm.js", "external-svm.js", "describe.js", "select.js"]) {
    const text = readFileSync(new URL(`../src/signers/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /^import .*["'](\.\.\/wallet|\.\/local)\.js["']/m, file);
  }
});
