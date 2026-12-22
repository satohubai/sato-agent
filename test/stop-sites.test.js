// Every place in this kit that signs or sends looks for the owner's stop right before it (src/stop.js). This reads the source and compares
// it with a list: each place by its exact line, and the guard line that belongs to it alone. A new place fails here, also next to a guard
// that is already there, and so does a place whose guard is gone, a request that is new, and a new file that reaches a private key. What
// the guards do is tested where each kind of spend is tested ("the owner's stop, at every moment of ...").
//
// What a scan of the source cannot see, so a review still has to:
//   - a name put together at run time (`x["si" + "gn"]`, `obj[name]` on an object with an ordinary name);
//   - a signature made inside a dependency, or by a function of this kit with a name that does not begin with "sign" (the files that
//     reach a key are listed at the end for that);
//   - a request whose method comes in a variable, or one made by a dependency. Every request that is written as a POST, a PUT or a PATCH
//     is on the list with what it carries; what is really in its body, the scan cannot tell;
//   - whether a guard's condition is right, or whether the code between a guard and its call waits for something;
//   - code behind a `//` inside a text, and code that is loaded from somewhere else.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A name that signs, or that hands something signed to a network: called, passed on, renamed or only mentioned. */
const NAMED =
  /\bsign[A-Z]\w*|\bpartiallySign\w*|\bedSign\b|\bcreateSign\b|\.\s*sign\b|\{[^{}]*\bsign\b[^{}]*\}\s*=|\bsend(?:Raw|User|Calls|Transaction|AndConfirm)\w*|\bwriteContract\w*|\bdeployContract\w*|\bwrapFetchWithPayment\b|\.\s*exchange\b|\beth_(?:sign|send)\w*/;
/** The same reached through brackets: `signer[method]`, `account["sign"]`. */
const COMPUTED = /(?:[sS]igner|[aA]ccount|[wW]allet|[cC]lient|\bpub)\s*(?:\?\.)?\[|[\w)\]]\s*(?:\?\.)?\[\s*["'`](?:sign|send|exchange)(?!\w*-)/;
/** A request that hands something over, whatever is in it. */
const POSTS = /["'`](?:POST|PUT|PATCH)["'`]|["'`]\/exchange/i;

/** The kit's own functions around a signature. Each is defined once, in this file, with its guard inside, so a call of one needs none. */
const WRAPPERS = { signAndSend: "src/base.js", signWithAgent: "src/purchase-solana.js", signAction: "src/perps/signer.js", signIn: "src/bitrefill.js" };
const WRAPPED = new RegExp(`(?<![.\\w])(?:${Object.keys(WRAPPERS).join("|")})\\b`, "g");

const GUARD = /\b(?:assertNotStopped|assertNotStoppedBeforeSending|guard)\s*\(/;
/** How many lines of code above the call its guard may stand. A request is written over more lines than a call. */
const NEAR = 3;
const NEAR_REQUEST = 6;

/** The places with a guard: file, the line, and the line of the guard that is there for this one place. */
const TRANSACTION = "assertNotStopped();";
const GUARDED = [
  ["src/base.js", "const signedTx = await c.wallet.signTransaction(prepared);", TRANSACTION],
  ["src/base.js", "await c.pub.sendRawTransaction({ serializedTransaction: signedTx });", "assertNotStoppedBeforeSending(`transaction ${h}`, { tx: h, explorer: explorer(chain, h), counted });"],
  ["src/base.js", "const signature = await c.account.signTypedData(agentWalletTypedData({ chain, agentId: id, newWallet: wallet, owner: wallet, deadline }));", TRANSACTION],
  ["src/bitrefill.js", "const signature = await account.signMessage({ message });", TRANSACTION],
  ["src/bitrefill.js", 'const second = await request(d, "POST", "/x402/connect", { body: {}, siwx: header });', 'assertNotStoppedBeforeSending("The sign-in message for Bitrefill", { counted: false });'],
  ["src/checkout.js", "const tx = await signTransactionMessageWithSigners(message);", TRANSACTION],
  ["src/passport-join.js", 'method: "POST",', 'if (!whileStopped) assertNotStoppedBeforeSending("The passport message for Sato Hub", { counted: false });'],
  ["src/perps/hl.js", "return this.exchange(body);", "if (!goesOnWhileStopped(action, { standIn })) assertNotStoppedBeforeSending(`The Hyperliquid ${action.type} action`, action.type === \"order\" ? { explorer: \"`sato-agent perps orders` (it asks Hyperliquid by client order id)\" } : { counted: false });"],
  ["src/perps/signer.js", "const sig = await account.signTypedData(l1TypedData(hash, isMainnet));", "if (!goesOnWhileStopped(wire)) assertNotStopped();"],
  ["src/perps/signer.js", "const sig = await account.signTypedData(userTypedData(type, signed));", "if (!goesOnWhileStopped(wire, { standIn })) assertNotStopped();"],
  ["src/purchase-solana.js", "const signed = await signTransaction([s.keyPair], tx);", TRANSACTION],
  ["src/referral-names.js", "return { chain, address: account.address.toLowerCase(), sign: async (message) => (guard(), account.signMessage({ message })) };", "same line"],
  ["src/referral-names.js", "return { chain, address: solanaSignerAddress(secret), sign: async (message) => (guard(), signSolana(message, secret)) };", "same line"],
  ["src/referral-names.js", 'method: "POST",', 'assertNotStoppedBeforeSending("The message for Sato Hub", { counted: false });'],
  ["src/send/solana.js", "const tx = await signTransactionMessageWithSigners(message);", TRANSACTION],
  ["src/signers/external-evm.js", "return client ? client.signTransaction({ ...tx, account, chain: viemChain(tx.chainId) }) : wallet.signTransaction(tx);", TRANSACTION],
  ["src/signers/external-evm.js", "return client ? client.sendTransaction({ ...tx, account, chain: viemChain(tx.chainId) }) : wallet.sendTransaction(tx);", TRANSACTION],
  ["src/signers/external-evm.js", "return client ? client.signTypedData({ ...data, account }) : wallet.signTypedData(data);", TRANSACTION],
  ["src/signers/external-evm.js", "return client ? client.signMessage({ account, message }) : wallet.signMessage({ message });", TRANSACTION],
  ["src/signers/external-svm.js", "return signer.signTransaction({ ...account, transaction, chain: WALLET_STANDARD_CHAIN });", TRANSACTION],
  ["src/signers/external-svm.js", "return signer.signAndSendTransaction({ ...account, transaction, chain: WALLET_STANDARD_CHAIN });", TRANSACTION],
  ["src/signers/external-svm.js", "return signer.signMessage({ ...account, message });", TRANSACTION],
  ["src/signers/local.js", "return signer.signTransaction(tx, { serializer });", TRANSACTION],
  ["src/signers/local.js", "return signer.signTypedData(data);", TRANSACTION],
  ["src/signers/local.js", "return signer.signMessage({ message });", TRANSACTION],
  ["src/signers/local.js", "const signed = await partiallySignTransaction([signer.keyPair], unsigned);", TRANSACTION],
  ["src/signers/local.js", "return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));", TRANSACTION],
  ["src/signers/providers/cdp.js", "return (await client.evm.signTransaction({ address, transaction })).signature;", TRANSACTION],
  ["src/signers/providers/cdp.js", "const { transactionHash } = await client.evm.sendTransaction({ address, network, transaction, idempotencyKey: key });", TRANSACTION],
  ["src/signers/providers/cdp.js", "return (await client.evm.signTypedData({ address, ...asked })).signature;", TRANSACTION],
  ["src/signers/providers/cdp.js", "return (await client.evm.signMessage({ address, message: request })).signature;", TRANSACTION],
  ["src/signers/providers/cdp.js", "const { signedTransaction, signature } = await client.solana.signTransaction({ address, transaction: base64(transaction) });", TRANSACTION],
  ["src/signers/providers/cdp.js", "const answer = await client.solana.sendTransaction({ network: \"solana\", transaction: wire, idempotencyKey: key });", TRANSACTION],
  ["src/signers/providers/cdp.js", "const { signature } = await client.solana.signMessage({ address, message: text });", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => eth().signTransaction(walletId, { params: { transaction: transaction(request) }, ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => eth().sendTransaction(walletId, { caip2: `eip155:${request.chainId}`, params: { transaction: transaction(request) }, idempotency_key, ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => eth().signTypedData(walletId, { params: { typed_data }, ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => eth().signMessage(walletId, { message: new Uint8Array(raw), ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => sol().signTransaction(walletId, { transaction: base64(transaction), ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => sol().signAndSendTransaction(walletId, { caip2: SOLANA_MAINNET, transaction: wire, idempotency_key, ...extra }));", TRANSACTION],
  ["src/signers/providers/privy.js", "const answer = await ask(() => sol().signMessage(walletId, { message, ...extra }));", TRANSACTION],
  ["src/signers/providers/turnkey.js", "return client.signRawPayload({ signWith: address, payload, encoding, hashFunction });", TRANSACTION],
  ["src/signers/providers/turnkey.js", "() => client.signTransaction({ signWith: address, unsignedTransaction: unsigned, type: \"TRANSACTION_TYPE_ETHEREUM\" }),", TRANSACTION],
  ["src/signers/providers/turnkey.js", "() => client.signTransaction({ signWith: address, unsignedTransaction: hex(transaction), type: \"TRANSACTION_TYPE_SOLANA\" }),", TRANSACTION],
  ["src/signers/providers/turnkey.js", "return ask(() => client.signRawPayload({ signWith: address, payload: hex(message), encoding: \"PAYLOAD_ENCODING_HEXADECIMAL\", hashFunction: \"HASH_FUNCTION_NOT_APPLICABLE\" }), svmSignature);", TRANSACTION],
  ["src/signers/providers/walletconnect.js", "const answer = await request(`eip155:${t.chainId}`, \"eth_sendTransaction\", [tx]);", TRANSACTION],
  ["src/signers/providers/walletconnect.js", "return request(chain, \"eth_signTypedData_v4\", [address, JSON.stringify(jsonSafe({ domain, types: { EIP712Domain, ...types }, primaryType, message }))]);", TRANSACTION],
  ["src/solana.js", "const tx = await signTransactionMessageWithSigners(message);", TRANSACTION],
  ["src/solana.js", 'await withTimeout(r.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send());', "assertNotStoppedBeforeSending(`transaction ${signature}`, { tx: signature, explorer: url });"],
  ["src/swap/solana.js", "const tx = await signTransaction([signer.keyPair], decodeTxBase64(plan.swap_transaction));", TRANSACTION],
];

/** The places without a guard of their own: file, the line, and why it needs none. */
const HUB_ASK = "a question to Sato Hub: nothing signed goes with it";
const MADE_BY_MAKE_SIGNER = "the signer comes from makeSigner (src/referral-names.js), whose `sign` has the guard";
const ELSEWHERE = [
  ["src/signers/adapter.js", 'export const METHODS = Object.freeze({ tx: "signTx", send: "sendTx", typed: "signTypedData", message: "signMessage" });', "the interface's method names; each adapter's own operation has the guard"],
  ["src/signers/external-evm.js", 'const [canTx, canSend, canTyped, canMessage] = ["signTransaction", "sendTransaction", "signTypedData", "signMessage"].map((n) => typeof wallet[n] === "function");', "only asks which methods the wallet has"],
  ["src/signers/providers/external-command.js", "const OPS = { signTx: \"tx\", sendTx: \"send\", signTypedData: \"typed\", signMessage: \"message\" };", "names the operations; `call` below has the guard before the one place that runs the command"],
  ["src/signers/providers/external-command.js", "if (family === \"svm\" && c.ops.includes(\"signTypedData\")) return bad(\"cannot list signTypedData: Solana has no typed data\");", "names the operations; `call` below has the guard before the one place that runs the command"],
  ["src/signers/providers/turnkey.js", "const signed = activity.result?.signTransactionResult?.signedTransaction;", "reads a result that Turnkey already holds; nothing is signed or sent"],
  ["src/signers/providers/turnkey.js", "const parts = activity.result?.signRawPayloadResult;", "reads a result that Turnkey already holds; nothing is signed or sent"],
  ["src/signers/providers/walletconnect.js", "evm: Object.freeze([\"eth_sendTransaction\", \"eth_signTypedData_v4\", \"personal_sign\"]),", "names a method; each request for it has its own guard"],
  ["src/signers/providers/walletconnect.js", "if (has(\"eth_sendTransaction\")) {", "names a method; each request for it has its own guard"],
  ["src/signers/providers/walletconnect.js", "if (has(\"eth_signTypedData_v4\")) {", "names a method; each request for it has its own guard"],
  ["src/signers/external-svm.js", 'const [canTx, canSend, canMessage] = ["signTransaction", "signAndSendTransaction", "signMessage"].map((n) => typeof signer[n] === "function");', "only asks which methods the signer has"],
  ["src/bitrefill.js", 'const first = await request(d, "POST", "/x402/connect", { body: {} });', "asks for the sign-in challenge; nothing is signed yet"],
  ["src/bitrefill.js", 'const r = await authed(d, "POST", "/x402/invoice/create", { body: { items: [item] } });', "an invoice: it takes no money and carries a session token, no signature"],
  ["src/bitrefill.js", 'r = await request(d, "POST", "/x402/invoice/pay", { body: { invoice_id: invoiceId }, token });', "asks for the invoice's terms, with no payment"],
  ["src/bitrefill.js", 'method: "POST",', "given to `pay` (src/x402.js), which has the guards"],
  ["src/checkout.js", 'const p = await merchantFetch(link, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: agent }) }, d);', "asks the merchant for a transaction; it gives an address only"],
  ["src/commerce.js", 'const h = await hubFetch(`${d.origin ?? commerceOrigin()}${ORDER_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product, chain, payer, recipient }) }, d);', "asks for an order's price and its unsigned transaction"],
  ["src/commerce.js", 'receipt = await (deps.signAndSend ?? signAndSend)(c, { to: check.prepared.to, data: check.prepared.data, gas: orderGasLimit(check.gas_used) }, (hash, at) => record({ id: entry.id, status: "signed", tx: hash, ...at }), { chain: quote.chain });', "the wrapper of src/base.js; `deps` is for the tests"],
  ["src/passport-join.js", 'return { chain: chain === "base" ? "evm" : "solana", address: s.address, sign: s.sign };', MADE_BY_MAKE_SIGNER],
  ["src/passport-join.js", "signed.push({ address: s.address, signature: await s.sign(message) });", MADE_BY_MAKE_SIGNER],
  ["src/passport-join.js", "const signature = await signer.sign(message);", MADE_BY_MAKE_SIGNER],
  ["src/perps/hl.js", 'method: "POST",', "the one request function of the client: /info asks, /exchange is reached only through `exchange` below"],
  ["src/perps/hl.js", 'return post("/exchange", body, { write: true });', "inside `exchange`; `send` is its only caller in the kit, and it has the guard"],
  ["src/perps/run.js", 'method: "POST",', "the outcome of an order for Sato Hub: nothing signed goes with it"],
  ["src/perps/signer.js", 'if (!account || typeof account.signTypedData !== "function" || !isAddress(account.address ?? "")) throw notAllowed("no signing key");', "looks whether there is a signer"],
  ["src/receipts.js", 'method: "POST",', "reads from an RPC node"],
  ["src/referral-names.js", "export async function signBase(message, privateKey) {", "the raw helper; nothing in the kit calls it (next test)"],
  ["src/referral-names.js", "return privateKeyToAccount(privateKey).signMessage({ message });", "inside signBase"],
  ["src/referral-names.js", "export function signSolana(message, secret) {", "the raw helper; makeSigner is the only caller, and it guards"],
  ["src/referral-names.js", 'return b58.decode(edSign(null, Buffer.from(message, "utf8"), solanaPrivateKey(secret)));', "inside signSolana"],
  ["src/referral-names.js", "const signature = await signer.sign(message);", MADE_BY_MAKE_SIGNER],
  ["src/referral-names.js", "const signature = await signer.sign(message);", MADE_BY_MAKE_SIGNER],
  ["src/research/client.js", 'method: "POST",', HUB_ASK],
  ["src/rpc.js", 'const SEND_METHODS = new Set(["eth_sendRawTransaction", "eth_sendTransaction"]);', "the names of the methods that are never sent twice"],
  ["src/satohub.js", 'method: "POST",', HUB_ASK],
  ["src/swap/evm.js", 'method: "POST",', "asks KyberSwap for the way back; it gives an address only"],
  ["src/swap/referral.js", 'method: "POST",', "tells Sato Hub about a swap that is already confirmed"],
  ["src/swap/solana.js", 'built = await jupiter("/swap", { method: "POST", body: bodyFor(quote) }, d);', "asks Jupiter for an unsigned transaction"],
  ["src/x402.js", "return signer[method](...args);", "inside stopAware, right after its own look (next test)"],
  ["src/x402.js", 'scheme: scheme ?? new ExactEvmScheme(stopAware(account, "signTypedData", held)),', "wrapped by stopAware"],
  ["src/x402.js", 'schemeV1: scheme ?? new ExactEvmSchemeV1(stopAware(account, "signTypedData", held)),', "wrapped by stopAware"],
  ["src/x402.js", 'const stoppable = stopAware(s, "signTransactions", held);', "wrapped by stopAware"],
  ["src/x402.js", 'if (["PUT", "PATCH", "DELETE"].includes(verb)) return { status: null, chain: chain.name, free: false, unquoted: true, offers: [], refusals: [] };', "only compares the method"],
  ["src/x402.js", 'const withBody = verb === "POST";', "only compares the method"],
  ["src/x402.js", "const paidFetch = wrapFetchWithPayment(fetchImpl, client);", "the x402 library signs and sends: its signer is wrapped by stopAware, and onAfterPaymentCreation looks again before it sends (next test)"],
];

/** The signing and sending names that are imported from a dependency, as they are written: a new one, or a new name for one, is looked at. */
const IMPORTED = [
  "src/checkout.js signTransactionMessageWithSigners",
  "src/purchase-solana.js signTransaction",
  "src/referral-names.js sign as edSign",
  "src/send/solana.js signTransactionMessageWithSigners",
  "src/signers/local.js partiallySignTransaction",
  "src/signers/local.js signBytes",
  "src/solana.js signTransactionMessageWithSigners",
  "src/swap/solana.js signTransaction",
  "src/x402.js wrapFetchWithPayment",
];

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
  "src/signers/local.js",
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

/** One source in two parts: `lines`, the code with the comments, the empty lines and the imports out, and `imports`, one text. */
function parts(text) {
  let block = false;
  let importing = false;
  const lines = [];
  const imports = [];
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
    if (!s) return;
    if (importing || /^import\b(?!\s*[.(])/.test(s)) {
      // An import ends with its file; what stands behind it on the same line is code.
      const end = s.match(/(?:\bfrom\s*|^import\s*)(["'])[^"']*\1\s*;?/);
      importing = !end;
      imports.push(end ? s.slice(0, end.index + end[0].length) : s);
      s = end ? s.slice(end.index + end[0].length).trim() : "";
    }
    if (s) lines.push({ n: i + 1, s });
  });
  return { lines, imports: imports.join(" ") };
}
const code = (text) => parts(text).lines;

/** The signing and sending names a source imports from a dependency, each as it is written ("sign as edSign"). */
function imported(text) {
  return [...parts(text).imports.matchAll(/\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)]
    .flatMap(([, names, from]) => names.split(",").map((n) => ({ name: n.trim().replace(/\s+/g, " "), from })))
    .filter(({ name, from }) => /^(?:sign\b|sign[A-Z]|partiallySign|send(?:Raw|User|Calls|Transaction|AndConfirm)|createSign|wrapFetchWithPayment)/.test(name) && !(from.startsWith(".") && (Object.hasOwn(WRAPPERS, name) || /^sign[a-z]/.test(name))))
    .map(({ name }) => name);
}

/**
 * [{ file, line, text, guard, guardLine }] for every place in one source that signs, sends or posts. A guard belongs to the first place
 * after it: `guard` is null when none stands near enough above, or when another place comes in between.
 */
function sites(file, text) {
  const lines = code(text);
  const found = [];
  let last = -1; // where the place before this one is: a guard above it is not for this one
  lines.forEach((l, i) => {
    const s = l.s.replace(WRAPPED, "wrapper");
    const post = POSTS.test(s);
    const call = NAMED.test(s) || COMPUTED.test(s);
    if (!post && !call) return;
    const from = Math.max(last + 1, i - (call ? NEAR : NEAR_REQUEST));
    let at = i;
    while (at >= from && !GUARD.test(lines[at].s)) at--;
    const has = at >= from;
    found.push({ file, line: l.n, text: l.s, guard: !has ? null : at === i ? "same line" : lines[at].s, guardLine: has ? lines[at].n : null });
    last = i;
  });
  return found;
}

/** What is wrong with one source, in words: places that are not on the lists, places of the lists that are gone, guards that are not theirs. */
function wrong(file, text) {
  const guarded = GUARDED.filter(([f]) => f === file).map(([, line, guard]) => ({ line, guard }));
  const elsewhere = ELSEWHERE.filter(([f]) => f === file).map(([, line]) => ({ line }));
  const take = (list, ok) => {
    const at = list.findIndex(ok);
    return at >= 0 ? list.splice(at, 1)[0] : null;
  };
  const out = [];
  const left = sites(file, text).filter((s) => !take(guarded, (g) => g.line === s.text && g.guard === s.guard));
  for (const s of left) if (!take(elsewhere, (e) => e.line === s.text)) out.push(`${file}:${s.line} is not on the list, or its own guard is not right before it: ${s.text}`);
  for (const g of [...guarded, ...elsewhere]) out.push(`${file} no longer has, with its guard: ${g.line}`);
  return out;
}

test("every place in src and bin that signs, sends or posts is on the list, each with its own guard", () => {
  assert.deepEqual(
    SOURCES.flatMap((s) => wrong(s.file, s.text)),
    [],
    "a new place needs its own `assertNotStopped()` right before the signature, or `assertNotStoppedBeforeSending(...)` right before the send (src/stop.js), and an entry in GUARDED. One that signs nothing and sends nothing signed goes in ELSEWHERE, with the reason",
  );
  const known = new Set(SOURCES.map((s) => s.file));
  for (const [file] of [...GUARDED, ...ELSEWHERE]) assert.ok(known.has(file), `${file} is gone. Take it off the list.`);
  for (const [, line, why] of ELSEWHERE) assert.ok(why?.length > 10, `no reason for: ${line}`);
  assert.deepEqual(SOURCES.flatMap((s) => imported(s.text).map((name) => `${s.file} ${name}`)).sort(), [...IMPORTED].sort(), "a signing name that is imported, or gets another name");
});

test("take any one of those guards away and the scan says so", () => {
  let tried = 0;
  for (const { file, text } of SOURCES) {
    for (const site of sites(file, text).filter((s) => s.guard && GUARDED.some(([f, line, guard]) => f === file && line === s.text && guard === s.guard))) {
      const lines = text.split("\n");
      lines[site.guardLine - 1] = lines[site.guardLine - 1].replace(GUARD, "nothing(");
      assert.notDeepEqual(wrong(file, lines.join("\n")), [], `${file}:${site.line} without its guard`);
      tried += 1;
    }
  }
  assert.equal(tried, GUARDED.length);
});

test("a new call next to a guard that is already there fails, before and after the call it belongs to, under any of these names", () => {
  const NEW = [
    "const more = await c.wallet.signTransaction(prepared);",
    "const more = await account.signMessage({ message });",
    "const more = await account.sign({ hash });",
    "const more = await account.signDigestForMe(hash);",
    "const more = await wallet.signAndSend(tx);",
    "const f = account.signTypedData;",
    "const { signTypedData } = account;",
    "const { sign: f } = account;",
    "const f = c.account.sign.bind(c.account);",
    'const more = await account["signMessage"]({ message });',
    'const more = await x["sign"](hash);',
    "const more = await signer[how](hash);",
    "const more = createSign('SHA256').update(m);",
    "await c.pub.sendRawTransaction({ serializedTransaction: signedTx });",
    "await c.wallet.sendTransaction(tx);",
    "await c.wallet.writeContract(call);",
    'await c.pub.request({ method: "eth_sendRawTransaction", params: [signedTx] });',
    "return this.exchange(body);",
    'await fetch(url, { method: "POST", body: JSON.stringify({ signature }) });',
    "await fetch(url, { method: 'post', body: signedTx });",
    'await post("/exchange", body);',
  ];
  for (const { file, text } of SOURCES) {
    const guarded = sites(file, text).filter((s) => s.guard && GUARDED.some(([f, line]) => f === file && line === s.text));
    for (const site of guarded) {
      for (const line of NEW) {
        for (const at of [site.line - 1, site.line]) {
          const lines = text.split("\n");
          lines.splice(at, 0, line);
          assert.ok(wrong(file, lines.join("\n")).some((w) => w.includes(line)), `${file}, new at line ${at + 1}: ${line}`);
        }
      }
      // The same line a second time, without a guard of its own.
      const lines = text.split("\n");
      lines.splice(site.line, 0, lines[site.line - 1]);
      assert.notDeepEqual(wrong(file, lines.join("\n")), [], `${file}:${site.line} twice`);
    }
  }
  // In a file that has none so far, with a guard too: it still has to be put on the list by a person.
  for (const line of NEW) assert.equal(wrong("src/new.js", `assertNotStopped();\n${line}\n`).length, 1, line);
  assert.deepEqual(wrong("src/new.js", "// account.signMessage(x)\nconst signed = 1;\nconst design = resign(signed);\n"), [], "words that only look like it");
  for (const from of ['import { signMessage as quiet } from "viem/accounts";', 'import {\n  sign as quiet,\n} from "node:crypto";']) assert.equal(imported(from).length, 1, from);
});

test("the kit's own functions around a signature are defined once, where the list says", () => {
  for (const [name, file] of Object.entries(WRAPPERS)) {
    const defined = SOURCES.flatMap((s) => code(s.text).filter((l) => new RegExp(`\\bfunction\\s+${name}\\b|\\b(?:const|let|var)\\s+${name}\\b|[{,]\\s*\\w+\\s*:\\s*${name}\\s*[,}]`).test(l.s)).map(() => s.file));
    assert.deepEqual(defined, [file], name);
    assert.ok(GUARDED.some(([f]) => f === file), `${file} has a guarded place`);
  }
});

test("the places that are guarded elsewhere: their guards are still there", () => {
  const text = (f) => SOURCES.find((s) => s.file === f).text;
  // Nobody outside src/referral-names.js signs with the raw helpers, and in it only makeSigner calls one.
  for (const s of SOURCES) if (s.file !== "src/referral-names.js") assert.doesNotMatch(s.text, /\bsign(?:Base|Solana)\b/, s.file);
  assert.equal(code(text("src/referral-names.js")).filter((l) => /\bsign(?:Base|Solana)\s*\(/.test(l.s) && !l.s.startsWith("export ")).length, 1);
  // Hyperliquid's /exchange: `send`, which has the guard, is the only caller of `exchange`.
  for (const s of SOURCES) assert.equal(code(s.text).filter((l) => /\.\s*exchange\b/.test(l.s)).length, s.file === "src/perps/hl.js" ? 1 : 0, s.file);
  // x402: every signer that this file gives to the library is wrapped, and the hook that runs before a payment is sent looks again.
  const x402 = code(text("src/x402.js")).map((l) => l.s);
  const aware = x402.findIndex((s) => s.startsWith("const stopAware = "));
  const signs = x402.indexOf("return signer[method](...args);");
  assert.ok(aware > 0 && signs > aware && x402.slice(aware, signs).includes("assertNotStopped();"), "stopAware looks before it signs");
  const schemes = x402.filter((s) => /new (?:Exact\w+Scheme\w*|\w+Scheme)\(/.test(s) && !/stopAware|stoppable/.test(s));
  assert.deepEqual(schemes.filter((s) => /account|signer|\bs\)/.test(s)), [], "a scheme gets a signer that is not wrapped by stopAware");
  const hook = x402.findIndex((s) => s.includes("onAfterPaymentCreation"));
  assert.ok(hook > 0 && x402.slice(hook).some((s) => s.startsWith("assertNotStoppedBeforeSending(")), "the look between the signature and sending");
});

test("the files that reach a private key are known: a new one has to be looked at", () => {
  const found = SOURCES.filter((s) => code(s.text).some((l) => KEYS.test(l.s))).map((s) => s.file).sort();
  assert.deepEqual(found, KEY_FILES);
});
