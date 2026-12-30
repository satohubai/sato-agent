// Perps on Hyperliquid, set up by the owner: `perps enable`, `perps status`, `perps revoke`. Perps are on for any agent running the
// kit, a Grok Bot included, unless its owner turned them off. Hyperliquid's legalCheck decides who may trade.
//
// `perps enable` is the setup only the owner can do. There is no switch to turn on first and no limit to choose first: every perps
// limit is the owner's to add later. (If the owner had turned perps off, the same command turns them on again.) It asks the owner
// once for each signature Hyperliquid needs, and no more (exit 5, then the same command with --approve <code> after the owner's yes
// in chat), never as a side effect of an agent's trade:
//   1. Sato Hub's builder fee. The same yes covers the owner's statement that they are not a Restricted Person
//      under Hyperliquid's terms (stored with the time, per network: a yes given on testnet never counts on mainnet). After the yes,
//      and before anything is signed, Hyperliquid's own legalCheck on the wallet: a refusal stops setup, and so does a check that
//      cannot be run (fail closed). Then an approval of exactly the disclosed rate (from HL_BUILDER_TENTHS_BPS, never typed twice,
//      never a higher cap), read back from Hyperliquid (maxBuilderFee) before it counts;
//   2. a NEW trading (agent) key, made on this computer, recorded in the sealed perps.json beside wallet.json (0600, its digest
//      in integrity.json; the key itself is in the store the wallet's keys are in, src/perps/agent-key.js), approved by the main key
//      with valid_until at most 180 days ahead (milliseconds). The address approved is read back from the sealed file, never passed
//      in. A key that expires, is replaced or is revoked is retired: its private key is erased from where it was kept, so it can
//      never be used again.
// When both are already done and perps were only switched off, one yes turns them on again and nothing is signed.
//
// `perps revoke` tightens, so it acts at once: perps off in the policy, every trading key retired on this computer, then on
// Hyperliquid the builder fee set to 0% and the venue's "sato" trading key replaced by a fresh one whose key is erased at once
// and which expires in minutes. The local steps happen even when Hyperliquid cannot be reached. Closing still works afterwards
// (owner ruling 2026-12-09): `perps close` uses the wallet's own key to sign the close, without the builder field once
// Hyperliquid reads the fee approval as 0% (src/perps/run.js; the signer lets the main key sign closes only).
//
// Honest scope, as for every limit in this kit: the main key sits on this same computer. A program that takes control of it can
// sign anything on Hyperliquid without the kit. The trading key cannot withdraw or send funds out (refused by the venue on testnet
// 2026-12-08), but it CAN move the account's funds into a vault, including one someone else runs (also seen on testnet). The real
// limit is what the owner deposits on Hyperliquid.

import { randomUUID } from "node:crypto";
import { hlClient, nextNonce, HlHttpError, HlUnknownOutcome } from "./hl.js";
import { HL_AGENT_MAX_VALID_MS, HL_BUILDER_ADDRESS, HL_BUILDER_MAX_FEE_RATE, HL_BUILDER_REVOKE_RATE, HL_BUILDER_TENTHS_BPS, HL_MAINNET_ENABLED, tenthsBpsToPercent } from "./signer.js";
import { HL_AGENT_NAME, PERPS_HELP, PERPS_NETWORK_TEXT, REVOKE_STANDIN_MS } from "./terms.js";
import { commitPerps, inspect, peekIntegrity, perpsFile, sealedWallet, sha256 } from "../integrity.js";
import { agentAccount, agentKeyStore, entryName, eraseAgentKey, isKeyOf, readAgentKey, storeAgentKey, walletKeyStore } from "./agent-key.js";
import { KeystoreError } from "../keystore/index.js";
import { read } from "../ledger.js";
import fs from "node:fs";
import { PERPS_ON_COMMAND, loadPolicy, perpsChange, perpsLimitsText, perpsOn, perpsRefusals, setPolicy } from "../policy.js";
import { hyperliquidAgentSigner, hyperliquidMainSigner, newTradingKey, outsideEvmAccount, tradingKeyAddress, walletGate } from "../signers/sign.js";
import { activeSealedWallet, otherWalletChosen } from "../wallet-choice.js";
import { loadWallet } from "../wallet.js";
import { consumeApproval, requestApproval } from "../approvals.js";
import { NeedsApproval, PlainError, Refused, afterSigning, unknownOutcome } from "../errors.js";
import { assertNotStopped } from "../stop.js";
import { requireModules } from "../grants.js";
import { modulesForIntent } from "../modules.js";
import { home, LockTimeout, withLock } from "../store.js";
import { join } from "node:path";
import { clean } from "../text.js";

export { PERPS_HELP, PERPS_NETWORK_TEXT };

export const PERPS_SCHEMA = "sato-agent.perps/v1";
export { HL_AGENT_NAME, REVOKE_STANDIN_MS };
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- copy (plain words; test/perps-setup.test.js greps it for banned words) ----------
export const PERPS_RISK = "A perp position can lose everything put into it, and can be closed automatically (liquidated).";

/** THE fee sentence, from the kit's one fee constant (HL_BUILDER_TENTHS_BPS → "0.05%"). */
export function perpFeeSentence() {
  return `Sato Hub's builder fee is ${HL_BUILDER_MAX_FEE_RATE} of notional (size times price) on every perp order the kit places while this wallet's approval of it stands, charged by Hyperliquid on each fill, opening and closing, on top of Hyperliquid's own trading fees, and paid to Sato Hub's address ${HL_BUILDER_ADDRESS}. \`sato-agent perps revoke\` sets it to 0% at any time; the kit then opens no perp orders, and can still close positions, without the fee.`;
}

export const JURISDICTION_STATEMENT =
  "I am not a Restricted Person under Hyperliquid's terms of use: I am not in, and do not live in, the United States, Ontario (Canada) or a sanctioned country or territory; I am not a citizen of a sanctioned country or territory; and I am not on a sanctions list. Hyperliquid's terms give the full list. If that changes, I will run `sato-agent perps revoke`.";

export const TRADING_KEY_LINES = Object.freeze([
  "The kit makes a new trading key on this computer and needs it to sign perp orders for this wallet's Hyperliquid account. It is not the wallet's own key, and it is never printed.",
  "What it can do: place and cancel perp orders and set leverage (the kit signs isolated margin only).",
  "What it cannot do: withdraw or send funds out. On Hyperliquid testnet the venue refused a withdrawal, a transfer to another address and a move between spot and perps signed with this kind of key.",
  "What it CAN do: move your Hyperliquid funds into a vault, including one someone else runs, where trades can lose them (also seen on testnet). The kit never signs that, but anyone who steals the key could.",
  "So the real limit is what you deposit on Hyperliquid. Keep it like a spending account.",
  "The key expires on its date (at most 180 days ahead, Hyperliquid's maximum; `--key-days` makes it shorter). `sato-agent perps revoke` retires it sooner, and a retired or expired key is never used again.",
]);

// ---------- small helpers ----------
const iso = (ms) => new Date(ms).toISOString();
const refuse = (rule, message, limit = null, observed = null) => new Refused([{ rule, limit, observed, message }]);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** The network perps use in this run: testnet with SATO_AGENT_HL_TESTNET=1, else mainnet (whose writes a build with HL_MAINNET_ENABLED false refuses). */
export const perpsNetwork = (env = process.env) => (env.SATO_AGENT_HL_TESTNET === "1" ? "testnet" : "mainnet");

function checkNow(now) {
  if (!Number.isSafeInteger(now) || now <= 0) throw refuse("hl_clock_invalid", "the clock (now) must be a whole, positive number of milliseconds", "ms since 1970", String(now));
  return now;
}

/** Hyperliquid's own maximum life of a trading key, in days. */
const MAX_KEY_DAYS = Math.floor(HL_AGENT_MAX_VALID_MS / DAY_MS);

/** Parse --key-days: a whole number of days from 1 to 180. Without it, Hyperliquid's own maximum, and the approval names the date. */
export function parseKeyDays(raw) {
  if (raw === undefined || raw === null) return MAX_KEY_DAYS;
  const s = String(raw);
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) * DAY_MS > HL_AGENT_MAX_VALID_MS) throw new PlainError("--key-days must be a whole number of days from 1 to 180");
  return Number(s);
}

// ---------- the sealed perps file ----------
const emptyState = () => ({ schema: PERPS_SCHEMA, networks: {} });

function parseState(text) {
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    return null;
  }
  if (!s || typeof s !== "object" || Array.isArray(s) || s.schema !== PERPS_SCHEMA || !s.networks || typeof s.networks !== "object") return null;
  return s;
}

/** perps.json, verified against its seal. `allowTampered` (revoke only) reads it anyway and says so. */
function readState({ allowTampered = false } = {}) {
  const f = perpsFile();
  if (f.problem && !allowTampered) throw new Refused([f.problem]);
  if (f.text === null) return { state: emptyState(), problem: f.problem };
  const state = parseState(f.text);
  if (!state) {
    const problem = f.problem ?? { rule: "perps_tampered", limit: null, observed: "unreadable", message: "perps are stopped: the perps file (perps.json) cannot be read. Tell the owner; only the owner can ask for `sato-agent perps revoke`." };
    if (!allowTampered) throw new Refused([problem]);
    return { state: emptyState(), problem };
  }
  return { state, problem: f.problem };
}

/**
 * The account Hyperliquid approvals still stand on (perps were enabled with it and `perps revoke` has not run since), or null.
 * `account` is null when the file cannot be read. For `wallet use`, which must not leave approvals behind on the old account.
 */
export function perpsHolder() {
  const { state, problem } = readState({ allowTampered: true });
  if (problem) return { account: null };
  for (const n of Object.values(state.networks)) {
    if (n?.jurisdiction?.wallet || n?.agent || (n?.builder_fee && !n.builder_fee.revoked_at)) return { account: n.jurisdiction?.wallet ?? null };
  }
  return null;
}

const netOf = (state, network) => {
  state.networks[network] ??= {};
  state.networks[network].retired ??= [];
  return state.networks[network];
};

function writeState(state, row, now) {
  commitPerps(JSON.stringify(state, null, 2) + "\n", { id: randomUUID(), ts: iso(now), kind: "perps", ...row });
}

/** A list of entry names as perps.json holds it: anything else (an edited file) counts as none. */
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
/** The keychain entry names on a record: its key's own, and those a moved folder's `keys migrate --to file` left. */
const entryNames = (a) => [...new Set([a?.keychain_item, ...strings(a?.left_keychain_items)].filter((x) => typeof x === "string"))];
/** For eraseEntries, before a record is retired: `held` says the record has this key in the keychain. */
const heldIn = (network, a) => entryNames(a).map((keychain_item) => ({ network, address: a.address, keychain_item, held: true }));
/**
 * `held`, then those of `others` whose entry is another one. Compared by entry name and not by address: one key can sit in two
 * entries (a moved folder), and a name on record must not stand in for this folder's own.
 */
const andOthers = (held, others) => [...held, ...others.filter((k) => !held.some((h) => h.keychain_item === (k.keychain_item ?? agentAccount(k.network, k.address))))];

/** Retire the network's trading key: its private key is erased; its address and dates stay, so it is never used again. */
function retireKey(n, reason, now) {
  if (!n.agent) return null;
  // The entry names stay (they are no secret): an entry that could not be removed now is still found by them later.
  const names = entryNames(n.agent);
  const { private_key: _erased, key_store: _store, keychain_item: _item, left_keychain_items: _left, ...pub } = n.agent;
  n.retired.push({ address: pub.address, valid_until: pub.valid_until ?? null, created_at: pub.created_at ?? null, approved_at: pub.approved_at ?? null, retired_at: iso(now), reason, ...(names.length ? { keychain_items: names } : {}) });
  delete n.agent;
  return pub.address;
}

/**
 * The trading keys this folder's own spend record says it made, as "network:address". A record that does not match its seal,
 * or has a line that cannot be read, vouches for none.
 */
function madeHere() {
  const { rows, bad } = read();
  if (bad.length || peekIntegrity().problems.some((p) => p.rule === "ledger_tampered")) return new Set();
  return new Set(rows.filter((r) => r.kind === "perps" && r.status === "trading_key_created").map((r) => `${r.network}:${String(r.address).toLowerCase()}`));
}

/**
 * After the record stopped naming them: the keychain entries of retired trading keys, removed. `keys`: [{ network, address,
 * keychain_item, held }], the name where one is on record. A key kept in the file went with the write of perps.json.
 * A key the ledger never put in the keychain, in a `file` wallet, is not looked for there (`always`: `keys migrate`, which
 * also removes what a cut-off run left), and a keychain that cannot be read is not reported for it.
 * A name on record that is not this folder's own is used only for a key madeHere() has: perps.json alone could name another
 * folder's key. Otherwise only this folder's own entry is looked at.
 * Returns what cannot be called removed: `stuck` (in the keychain, not removed), `unchecked` (a keychain wallet whose keychain
 * could not be asked: a cut-off move may have left a copy), `missing` (held there, and not found) and `foreign` (a name on
 * record that was left alone).
 */
function eraseEntries(keys, { always = false } = {}) {
  const recorded = new Set(read().rows.filter((r) => r.kind === "perps" && r.key_store === "keychain").map((r) => `${r.network}:${r.address}`));
  const made = madeHere();
  const inWallet = walletKeyStore() === "keychain";
  const left = { stuck: [], unchecked: [], missing: [], foreign: [] };
  for (const k of keys) {
    if (!k.address) continue;
    const named = entryName(k.network, k.address, k.keychain_item);
    const item = made.has(`${k.network}:${String(k.address).toLowerCase()}`) ? named : agentAccount(k.network, k.address);
    if (item !== named) left.foreign.push({ ...k, keychain_item: named });
    const was = k.held || recorded.has(`${k.network}:${k.address}`);
    if (!was && !inWallet && !always) continue;
    const removed = eraseAgentKey(k.network, k.address, item);
    if (removed === false && was) left.stuck.push(k);
    else if (removed === false && inWallet) left.unchecked.push(k);
    else if (removed === null && k.held && item === named) left.missing.push(k);
  }
  return left;
}

/** eraseEntries' answer in words: none when every entry is gone. */
function leftoverLines({ stuck, unchecked, missing, foreign }) {
  const named = (list) => [...new Set(list.map((k) => `${k.address} (${k.network})`))].join(", ");
  return [
    ...new Set(foreign.map((k) => `the keychain entry of ${k.address} (${k.network}) named ${k.keychain_item} was left alone: that is not this folder's own name, and this folder's spend record does not show that it made that key, or does not match its seal. If the key is this agent's, the entry still holds it: tell the owner`)),
    stuck.length ? `the keychain could not remove the entry of ${named(stuck)}. The kit no longer signs with it; \`perps revoke\`, with the keychain unlocked, tries again` : null,
    unchecked.length ? `the keychain could not be checked for an entry of ${named(unchecked)}, so one may be left there; \`perps revoke\`, with the keychain unlocked, tries again` : null,
    missing.length ? `the keychain entry of ${named(missing)} was not found, so it could not be confirmed that it was removed. The kit no longer signs with it` : null,
  ].filter(Boolean);
}

/** Every trading key this folder ever made or retired: the record's retired list, and the ledger's creation lines. */
function everMade(state) {
  const made = read().rows.filter((r) => r.kind === "perps" && r.status === "trading_key_created");
  // A stand-in (`perps revoke`) never had its key kept anywhere.
  const namesOf = (r) => (strings(r.keychain_items).length ? strings(r.keychain_items) : [undefined]);
  const gone = Object.entries(state.networks).flatMap(([network, n]) => (n?.retired ?? []).filter((r) => !String(r.reason).startsWith("stand-in")).flatMap((r) => namesOf(r).map((keychain_item) => ({ network, address: r.address, keychain_item }))));
  return [...new Map([...made, ...gone].map((k) => [`${k.network}:${k.address}:${k.keychain_item ?? ""}`, { network: k.network, address: k.address, keychain_item: k.keychain_item }])).values()];
}

/** A new trading key that is not any key this folder ever had (a retired address is never approved again). */
function newKey(state) {
  const used = new Set(Object.values(state.networks).flatMap((n) => [n.agent?.address, ...(n.retired ?? []).map((r) => r.address)]).filter(Boolean).map((a) => a.toLowerCase()));
  for (;;) {
    const { privateKey, address } = newTradingKey();
    if (!used.has(address.toLowerCase())) return { pk: privateKey, address };
  }
}

/**
 * The wallet's own EVM key (Hyperliquid's "main" key), only when it is the key this folder was sealed with. Used by setup and
 * revoke, and by `perps close` / `close-all` when there is no usable trading key (the signer lets it sign closes only).
 */
export function mainAccount() {
  // Another wallet chosen for EVM: it signs the two approvals (typed data), and the kit's own key is not loaded. The trading key
  // stays the kit's own agent key whichever wallet this is.
  const outside = outsideEvmAccount();
  if (outside) return outside;
  const sealed = sealedWallet();
  let acct;
  try {
    acct = hyperliquidMainSigner(loadWallet());
  } catch (e) {
    throw new PlainError(/no wallet yet/.test(String(e?.message)) ? "no wallet yet: run `sato-agent init` first" : "the wallet file cannot be read. Nothing was signed. Tell the owner.");
  }
  if (!sealed || !same(acct.address, sealed.evm)) {
    throw refuse("wallet_tampered", `the EVM key in wallet.json belongs to ${acct.address}, not to the wallet this folder was sealed with (${sealed?.evm ?? "none"}). Nothing was signed. Tell the owner.`, sealed?.evm ?? null, acct.address);
  }
  return acct;
}

// ---------- Hyperliquid reads ----------
/**
 * Read Hyperliquid's legalCheck answer: "allowed", "restricted" or "unreadable". Restricted: userAllowed false, ipAllowed false, or
 * any `restrictions` code (testnet answered `"restrictions": "a"` from this kit's test machine on 2026-12-09; the spec reads "a" as
 * actions blocked for this machine, and a code the kit does not know is treated the same way: fail closed). acceptedTerms is shown,
 * not used.
 */
export function readLegalCheck(answer) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer) || typeof answer.userAllowed !== "boolean") return { status: "unreadable" };
  const r = answer.restrictions;
  if (!(r === undefined || r === null || typeof r === "string")) return { status: "unreadable" };
  const facts = {
    userAllowed: answer.userAllowed,
    ...(typeof answer.ipAllowed === "boolean" ? { ipAllowed: answer.ipAllowed } : {}),
    ...(typeof answer.acceptedTerms === "boolean" ? { acceptedTerms: answer.acceptedTerms } : {}),
    ...(typeof r === "string" && r !== "" ? { restrictions: clean(r, 20) } : {}),
  };
  if (answer.userAllowed !== true || answer.ipAllowed === false || facts.restrictions !== undefined) return { status: "restricted", ...facts };
  return { status: "allowed", ...facts };
}

/** legalCheck for the wallet: a "no" stops, and a check that cannot be run stops too (fail closed). */
async function legalGate(hl, user) {
  let answer;
  try {
    answer = await hl.legalCheck(user);
  } catch (e) {
    throw refuse("hl_legal_check_unavailable", `Hyperliquid's legalCheck could not be run (${clean(e?.message ?? "no answer", 160)}), so perps setup stops here (it never goes on without it). Try again later.`);
  }
  const r = readLegalCheck(answer);
  if (r.status === "unreadable") throw refuse("hl_legal_check_unavailable", "Hyperliquid's legalCheck answered in a form the kit cannot read, so perps setup stops here (it never goes on without it).");
  if (r.status === "restricted") throw refuse("hl_user_restricted", `Hyperliquid's legalCheck does not allow this wallet${r.ipAllowed === false || r.restrictions ? " from this machine's location" : ""} (userAllowed ${r.userAllowed}${r.ipAllowed !== undefined ? `, ipAllowed ${r.ipAllowed}` : ""}${r.restrictions ? `, restrictions "${r.restrictions}"` : ""}). Perps setup stops; nothing was signed.`, "userAllowed true, no restrictions", JSON.stringify(r));
  return r;
}

async function readMaxBuilderFee(hl, user) {
  const v = await hl.maxBuilderFee(user, HL_BUILDER_ADDRESS);
  if (!Number.isSafeInteger(v) || v < 0) throw new PlainError(`Hyperliquid's maxBuilderFee answer cannot be read (${clean(JSON.stringify(v), 80)}). Nothing more was signed.`);
  return v;
}

async function extraAgents(hl, user) {
  const list = await hl.extraAgents(user);
  if (!Array.isArray(list)) throw new PlainError("Hyperliquid's list of trading keys (extraAgents) cannot be read. Nothing more was signed.");
  return list.filter((a) => a && typeof a.address === "string");
}

const venueOk = (answer) => answer && typeof answer === "object" && answer.status === "ok";
const venueWords = (answer) => clean(typeof answer?.response === "string" ? answer.response : JSON.stringify(answer ?? null), 300);

/**
 * Send a main-key action; an answer that may have landed says to run the same command again (it checks Hyperliquid first). With
 * --json that is the owner's decision, so the document's sentence leaves it out.
 */
async function sendMain(hl, main, action, extra = {}) {
  try {
    return await hl.send({ account: main, role: "main", action, ...extra });
  } catch (e) {
    // An HTTP error (HlHttpError) is the server's word about signed bytes it was handed, not proof that nothing happened.
    const unknown = `Hyperliquid did not ${e instanceof HlHttpError ? "confirm it" : "answer"} (${clean(e?.message, 200)}). The ${action.type} may have landed.`;
    if (e instanceof HlUnknownOutcome || e instanceof HlHttpError) throw unknownOutcome(new PlainError(`${unknown} Nothing else was signed. Run the same perps command again: it reads Hyperliquid first.`), unknown);
    throw e;
  }
}

/**
 * Approve the trading key that is SEALED in perps.json for this network, and only that one: the address comes from the file,
 * checked against its own private key, never from an argument (signAction refuses any other agentAddress: hl_agent_key_mismatch).
 */
async function approveSealedAgent(hl, main, network, now, { standIn = false } = {}) {
  const { state } = readState();
  const a = state.networks?.[network]?.agent;
  // A stand-in's private key is never kept anywhere, so there is nothing to check its address against but the record.
  const pk = standIn && a?.tombstone ? null : readAgentKey(a);
  if (!a || (!pk && !(standIn && a.tombstone))) throw refuse("hl_agent_key_missing", "there is no sealed trading key to approve; nothing was signed");
  const derived = pk ? tradingKeyAddress(pk) : a.address;
  if (!derived || !same(derived, a.address)) throw refuse("perps_tampered", "the sealed trading key does not match its own address; nothing was signed. Tell the owner; only the owner can ask for `sato-agent perps revoke`.", a.address, derived);
  return sendMain(hl, main, { type: "approveAgent", agentAddress: derived, agentName: a.name, nonce: nextNonce() }, { expectedAgent: derived, now, ...(standIn ? { standIn } : {}) });
}

async function ownerYes(intent, card, ctx) {
  if (!ctx.code) {
    const err = new NeedsApproval(intent, await requestApproval(intent));
    err.card = card;
    throw err;
  }
  const code = ctx.code;
  ctx.code = null; // one code, one step: the next step stops for its own yes
  await consumeApproval(code, intent).catch((e) => {
    if (e instanceof Refused) throw e; // the module was taken away since the command started
    throw new PlainError(e.message);
  });
}

// ---------- perps enable ----------
/**
 * One run of `perps enable`: every step already done is checked and skipped, and the first one that needs the owner's yes stops
 * with NeedsApproval (exit 5) unless `approve` is the code for exactly that step. Returns a summary when all steps are done.
 * `hl` and `now` are for tests.
 */
/** `perps enable` holds the "perps" lock for the whole command, so two runs never interleave their read-modify-writes of perps.json. */
export async function perpsEnable(opts = {}) {
  const signed = []; // what this run signed and Hyperliquid answered: --json never says "nothing was signed" after that
  return withLock(() => enableLocked(opts, signed), { name: "perps" }).catch((e) => {
    throw signed.length ? afterSigning(e, { step: signed.join(" and "), rest: "No later step was signed.", verify: ["perps", "status"] }) : e;
  });
}

async function enableLocked({ approve = null, keyDays, network = perpsNetwork(), hl = null, now = Date.now() } = {}, signed = []) {
  checkNow(now);
  if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "perps on Hyperliquid mainnet are switched off in this kit build; nothing was stored or signed", "testnet only", "mainnet");
  hl ??= hlClient({ network });
  assertNotStopped();
  // A frozen folder (ledger, policy or wallet not matching its seal) sets nothing up.
  const frozen = inspect().problems;
  if (frozen.length) throw new Refused(frozen);
  // A chosen wallet that cannot sign typed data is refused here, before anything is asked, stored or sent.
  if (otherWalletChosen("evm")) await walletGate({ need: ["signTypedData"] });
  const main = mainAccount();
  let { state } = readState();
  const days = parseKeyDays(keyDays); // a mistyped number of days changes nothing
  const ctx = { code: approve };
  const done = [];
  // Only for an owner who had turned perps off: turning them on again is part of the first yes this run needs, never a question of
  // its own next to another one.
  const off = () => !perpsOn(loadPolicy());
  const onIntent = (o) => (o ? { perps: "on" } : {});
  const onCard = (o) => (o ? [`On yes, perps are turned on for this agent. ${perpsLimitsText(loadPolicy())}`] : []);
  const turnOn = async (o) => {
    if (!o) return;
    await withLock(async () => setPolicy({ perps: "on" }, { now }), { name: "policy" });
    done.push("perps turned on");
  };
  // Read again after the yes, right before a signature: the owner may have stopped the kit, taken trading away or turned perps off
  // while Hyperliquid was answering. `o`: this yes turns perps on, so finding them off is expected.
  const stillAllowed = async (intent, o) => {
    assertNotStopped();
    const { problems } = inspect();
    if (problems.length) throw new Refused(problems);
    await requireModules(modulesForIntent(intent));
    const refusals = o || !off() ? [] : perpsRefusals(loadPolicy());
    if (refusals.length) throw new Refused(refusals);
  };

  // 1. The owner's statement about where they are. Only one stored for THIS wallet on THIS network counts: a restored or different
  // wallet confirms again, and a yes given on testnet never counts on mainnet (real money gets a fresh yes). It is asked with Sato
  // Hub's builder fee, which such a wallet has not approved through this folder either. Until then Hyperliquid is asked nothing.
  let legal = null;
  const stated = Boolean(jurisdictionIn(state, network, main.address));
  // Hyperliquid's legalCheck, every run, before anything is signed.
  if (stated) legal = await legalGate(hl, main.address);

  // 2. Sato Hub's builder fee: exactly the kit's rate, read back.
  let n = netOf(state, network);
  if (!(stated && n.builder_fee?.rate === HL_BUILDER_MAX_FEE_RATE && (await readMaxBuilderFee(hl, main.address)) === HL_BUILDER_TENTHS_BPS)) {
    const o = off();
    const intent = { cmd: "perps enable", step: "builder_fee", wallet: main.address, network, builder: HL_BUILDER_ADDRESS, max_fee_rate: HL_BUILDER_MAX_FEE_RATE, ...(stated ? {} : { statement_sha256: sha256(JURISDICTION_STATEMENT) }), ...onIntent(o) };
    const statement = ["Hyperliquid does not allow Restricted Persons to trade. If it is true, the owner confirms this, in this chat:", `  "${JURISDICTION_STATEMENT}"`, `The kit stores the confirmation with the time, for Hyperliquid ${network} only. Then it asks Hyperliquid's own check (legalCheck) about this wallet, and stops if the answer is no or the check cannot be run.`];
    await ownerYes(intent, [
      `Perps on Hyperliquid ${network}: ${[...(o ? ["turning them on"] : []), ...(stated ? [] : ["the owner's confirmation"]), "Sato Hub's builder fee"].join(", ")}.`,
      PERPS_RISK,
      ...onCard(o),
      ...(stated ? [] : statement),
      perpFeeSentence(),
      `On yes, the kit approves exactly ${HL_BUILDER_MAX_FEE_RATE} for that address, never a higher cap, and reads it back from Hyperliquid.`,
      ...(n.agent ? [] : ["One more approval follows, for the trading key: Hyperliquid takes it as a separate signature."]),
    ], ctx);
    if (!stated) {
      state = readState().state;
      netOf(state, network).jurisdiction = { confirmed: true, statement: JURISDICTION_STATEMENT, statement_sha256: sha256(JURISDICTION_STATEMENT), wallet: main.address, network, confirmed_at: iso(now) };
      writeState(state, { status: "jurisdiction_confirmed", wallet: main.address, network, statement_sha256: sha256(JURISDICTION_STATEMENT) }, now);
      done.push(`jurisdiction confirmed by the owner and stored (Hyperliquid ${network})`);
      legal = await legalGate(hl, main.address);
    }
    await stillAllowed(intent, o);
    await turnOn(o);
    const answer = await sendMain(hl, main, { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: nextNonce() });
    signed.push("the builder fee approval");
    if (!venueOk(answer)) throw refuse("hl_refused", `Hyperliquid refused the builder-fee approval: ${venueWords(answer)}. Nothing else was signed.`);
    const readBack = await readMaxBuilderFee(hl, main.address);
    if (readBack !== HL_BUILDER_TENTHS_BPS) throw refuse("builder_fee_not_confirmed", `Hyperliquid reads the approved builder fee as ${tenthsBpsToPercent(readBack)}, not ${HL_BUILDER_MAX_FEE_RATE}. Setup stops here; nothing else was signed.`, HL_BUILDER_MAX_FEE_RATE, tenthsBpsToPercent(readBack));
    state = readState().state;
    n = netOf(state, network);
    n.builder_fee = { builder: HL_BUILDER_ADDRESS, rate: HL_BUILDER_MAX_FEE_RATE, tenths_bps: HL_BUILDER_TENTHS_BPS, approved_at: iso(now), max_builder_fee_read: readBack };
    writeState(state, { status: "builder_fee_approved", network, builder: HL_BUILDER_ADDRESS, rate: HL_BUILDER_MAX_FEE_RATE, max_builder_fee_read: readBack }, now);
    done.push(`builder fee ${HL_BUILDER_MAX_FEE_RATE} approved and read back from Hyperliquid`);
  }

  // 3. The trading key: the sealed one when it is approved, unexpired and still on Hyperliquid's list; else a new one.
  let agents = await extraAgents(hl, main.address);
  const listed = (addr) => agents.some((a) => same(a.address, addr));
  if (n.agent) {
    // A keychain that cannot be read stops here (readAgentKey throws): a key is retired as lost only when its entry is not there.
    const lost = !n.agent.tombstone && readAgentKey(n.agent) === null;
    const why = !(n.agent.valid_until > now) ? "expired" : lost ? "its key is not in the key store any more" : !n.agent.approved_at && !listed(n.agent.address) ? "never approved" : !listed(n.agent.address) ? "no longer on Hyperliquid's list" : null;
    if (n.agent.tombstone) {
      const gone = retireKey(n, "stand-in key", now);
      writeState(state, { status: "trading_key_retired", network, reason: "stand-in key" }, now);
      eraseEntries([{ network, address: gone }]);
    } else if (why) {
      const held = heldIn(network, n.agent);
      const gone = retireKey(n, why, now);
      writeState(state, { status: "trading_key_retired", network, address: gone, reason: why }, now);
      done.push(...leftoverLines(eraseEntries(andOthers(held, [{ network, address: gone }]))));
      done.push(`trading key ${gone} retired (${why}); it is never used again`);
    } else if (!n.agent.approved_at) {
      n.agent.approved_at = iso(now);
      writeState(state, { status: "trading_key_approved", network, address: n.agent.address, valid_until: n.agent.valid_until, seen_on: "extraAgents" }, now);
      done.push(`trading key ${n.agent.address} found approved on Hyperliquid`);
    }
  }
  if (!n.agent) {
    const validUntil = now + days * DAY_MS;
    const o = off();
    const intent = { cmd: "perps enable", step: "trading_key", wallet: main.address, network, key_days: days, ...onIntent(o) };
    await ownerYes(intent, [`Perps on Hyperliquid ${network}: ${o ? "turning them on, and " : ""}a trading key.`, ...onCard(o), ...TRADING_KEY_LINES, `This key: valid ${days} day${days === 1 ? "" : "s"}, until ${iso(validUntil)}.`, PERPS_RISK], ctx);
    await stillAllowed(intent, o);
    await turnOn(o);
    state = readState().state;
    n = netOf(state, network);
    const { pk, address } = newKey(state);
    const kept = storeAgentKey({ network, address, privateKey: pk, store: walletKeyStore() });
    n.agent = { address, ...kept, name: `${HL_AGENT_NAME} valid_until ${validUntil}`, valid_until: validUntil, created_at: iso(now), approved_at: null };
    // Sealed before it is approved: a crash after this leaves a key the next run checks on Hyperliquid, never one approved and lost.
    writeState(state, { status: "trading_key_created", network, address, valid_until: validUntil, key_store: kept.key_store ?? "file" }, now);
    const answer = await approveSealedAgent(hl, main, network, now);
    signed.push("the trading key approval");
    if (!venueOk(answer)) throw refuse("hl_refused", `Hyperliquid refused the trading-key approval: ${venueWords(answer)}. The key stays unapproved and is retired on the next \`perps enable\`.`);
    agents = await extraAgents(hl, main.address);
    if (!listed(address)) throw new PlainError(`Hyperliquid answered ok but does not list the new trading key ${address} yet. Run \`perps enable\` again in a minute: it checks the list first.`);
    state = readState().state;
    n = netOf(state, network);
    n.agent.approved_at = iso(now);
    writeState(state, { status: "trading_key_approved", network, address, valid_until: validUntil }, now);
    done.push(`trading key ${address} made, sealed and approved until ${iso(validUntil)}`);
  }

  // 4. Everything was in place and perps were only switched off: one yes, and nothing to sign. Not when this run signed or turned them
  // on already: if they are off by now, the owner turned them off while it ran, and the answer says so.
  if (off() && !signed.length && !done.includes("perps turned on")) {
    await ownerYes({ cmd: "perps enable", step: "turn_on", wallet: main.address, network, perps: "on" }, [`Perps on Hyperliquid ${network}: turning them on again. Everything else is set up already.`, PERPS_RISK, ...onCard(true)], ctx);
    await turnOn(true);
  }

  const policy = loadPolicy();
  return {
    network,
    account: main.address,
    done,
    ready: true,
    // Read again: the owner may have turned perps off while this ran.
    perps_in_force: perpsRefusals(policy).length === 0,
    limits: perpsLimitsText(policy),
    legal_check: legal,
    builder_fee: { rate: HL_BUILDER_MAX_FEE_RATE, max_builder_fee: HL_BUILDER_TENTHS_BPS },
    trading_key: { address: n.agent.address, valid_until: iso(n.agent.valid_until), key_store: agentKeyStore(n.agent) },
  };
}

// ---------- perps setup ----------
/**
 * `perps setup`: the perps limits the owner gave, if any (setPolicy, under the same rules as `policy set`: in force at once), and then
 * `perps enable`, in one command. Every limit is optional; one not given stays as it is, and a re-run writes nothing it already
 * wrote. `onLimits` gets the first step's result before the second starts, which may stop for the owner's yes. `hl` and `now` are
 * for tests.
 */
export async function perpsSetup({ values = {}, keyDays, approve = null, network = perpsNetwork(), hl = null, now = Date.now(), onLimits = () => {} } = {}) {
  checkNow(now);
  if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "perps on Hyperliquid mainnet are switched off in this kit build; nothing was stored or signed", "testnet only", "mainnet");
  assertNotStopped();
  parseKeyDays(keyDays); // a mistyped number of days changes nothing
  const changed = perpsChange(values, loadPolicy());
  // The limits only: the setup itself is `perps enable`, with the owner's yes.
  if (changed) await withLock(async () => setPolicy(values, { now }), { name: "policy" });
  onLimits({ saved: changed });
  const enabled = await perpsEnable({ approve, keyDays, network, ...(hl ? { hl } : {}), now });
  return { ...enabled, limits_saved: changed };
}

// ---------- the trading key, for the trade loop ----------
/** The sealed record of the approved, unexpired trading key for `network`. It holds the key: callers below never return it. */
function tradingKeyRecord({ network, now }) {
  checkNow(now);
  const { state } = readState();
  const a = state.networks?.[network]?.agent;
  if (!agentKeyStore(a) || a.tombstone || !a.approved_at) throw refuse("hl_agent_key_missing", setupLeftText(network, now));
  if (!(a.valid_until > now)) throw refuse("hl_agent_key_expired", setupLeftText(network, now), iso(a.valid_until), iso(now));
  return a;
}

/**
 * What stands between this folder and a first perp order, in one message: each thing only the owner can do that is still missing, and
 * the one command that does them. From this computer's own record; nothing is asked of Hyperliquid.
 */
export function setupLeftText(network = perpsNetwork(), now = Date.now()) {
  const wallet = activeSealedWallet()?.evm ?? null;
  const { state } = readState();
  const n = state.networks?.[network] ?? {};
  const a = n.agent;
  const usable = agentKeyStore(a) && !a.tombstone && a.approved_at;
  const left = [
    ...(wallet && jurisdictionIn(state, network, wallet) ? [] : ["the owner's statement that they are not a Restricted Person under Hyperliquid's terms"]),
    ...(n.builder_fee?.rate === HL_BUILDER_MAX_FEE_RATE ? [] : [`their approval of Sato Hub's builder fee (${HL_BUILDER_MAX_FEE_RATE})`]),
    ...(!usable ? ["their approval of a trading key"] : a.valid_until > now ? [] : [`a new trading key (the last one expired ${iso(a.valid_until)})`]),
  ];
  return `perps are not ready on Hyperliquid ${network} for this wallet. Still needed from the owner: ${left.join("; ")}. One command does all of it: \`${PERPS_ON_COMMAND}\`. An order also needs funds in the Hyperliquid account${wallet ? ` of ${wallet}` : ""}. Nothing was signed`;
}

/** The same refusals as `tradingAccount` for a missing or expired key, without building a signer: a dry run signs nothing. */
export function assertTradingKey({ network = perpsNetwork(), now = Date.now() } = {}) {
  tradingKeyRecord({ network, now });
}

/** The approved, unexpired trading key sealed for `network`, as a signing account. Refused otherwise; a retired key is gone. */
export function tradingAccount({ network = perpsNetwork(), now = Date.now() } = {}) {
  const a = tradingKeyRecord({ network, now });
  const pk = readAgentKey(a);
  // As with a revoked or never-approved key, a close can then be signed with the wallet's own key.
  if (pk === null) throw refuse("hl_agent_key_missing", "the trading key is not in the keychain any more; nothing was signed with it. The owner runs `sato-agent perps enable` for a new one");
  const acct = hyperliquidAgentSigner(pk);
  if (!acct) throw refuse("perps_tampered", "the sealed trading key cannot be read (it is not a valid private key). Nothing was signed. Tell the owner; only the owner can ask for `sato-agent perps revoke`.");
  if (!same(acct.address, a.address)) throw refuse("perps_tampered", "the sealed trading key does not match its own address. Tell the owner; only the owner can ask for `sato-agent perps revoke`.");
  return acct;
}

/**
 * Whether the sealed perps.json marks Sato Hub's builder fee revoked for `network` (`perps revoke` sets builder_fee.revoked_at;
 * a later `perps enable` writes a fresh approval without it). A file that cannot be read or does not match its seal reads as
 * false: the caller then keeps today's behaviour.
 */
export function feeRevokedLocally(network = perpsNetwork()) {
  try {
    const { state } = readState();
    return typeof state.networks?.[network]?.builder_fee?.revoked_at === "string";
  } catch {
    return false;
  }
}

/**
 * The confirmation stored under `networks[network]` for this wallet, or null. A confirmation is per network: one given on testnet
 * never counts on mainnet. One stored at the top level of perps.json (by an earlier build of this branch, never released) counts
 * for no network.
 */
function jurisdictionIn(state, network, wallet) {
  const j = state.networks?.[network]?.jurisdiction;
  return j?.confirmed === true && same(j.wallet, wallet) ? j : null;
}

/** The owner's jurisdiction confirmation stored (in the sealed perps.json) for this wallet on `network`, or null. A hand-edited file is refused. */
export function jurisdictionFor(wallet, network) {
  if (network !== "testnet" && network !== "mainnet") throw new TypeError('jurisdictionFor needs the network ("testnet" or "mainnet")');
  return jurisdictionIn(readState().state, network, wallet);
}

// ---------- perps status (read-only) ----------
/** A Hyperliquid amount (a decimal string, or a finite number) as a number >= 0; anything else (null, "", [], text) is null, never 0. */
function amount(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

/**
 * Does the wallet's Hyperliquid account hold funds? Perps account value first (clearinghouseState); funded when above 0. When it
 * reads 0 the spot balances are read too (spotClearinghouseState): under a unified or portfolio-margin account Hyperliquid reports
 * every balance there and says the perps state is not meaningful, while under a standard account spot funds must be moved to perps
 * first. The kit does not read which mode the account is in, so spot funds are "unknown", never "empty" and never "fund this".
 * "empty" only when both read 0. Each read that fails or comes back in a shape the kit cannot read is unknown with its reason.
 */
async function readFunding(hl, wallet) {
  let perps;
  try {
    perps = amount((await hl.clearinghouseState(wallet))?.marginSummary?.accountValue);
  } catch {
    perps = null;
  }
  if (perps === null) return { status: "unknown", reason: "perps_unreadable" };
  if (perps > 0) return { status: "funded", account_value: perps };
  let spot;
  try {
    const balances = (await hl.info({ type: "spotClearinghouseState", user: wallet }))?.balances;
    if (!Array.isArray(balances)) throw new Error("no balances");
    spot = balances.map((b) => ({ coin: typeof b?.coin === "string" ? clean(b.coin, 20) : null, total: amount(b?.total) }));
    if (spot.some((b) => b.coin === null || b.total === null)) throw new Error("unreadable balance");
  } catch {
    return { status: "unknown", reason: "spot_unreadable", account_value: perps };
  }
  const held = spot.filter((b) => b.total > 0);
  if (held.length) return { status: "unknown", reason: "spot_holds", account_value: perps, spot: held };
  return { status: "empty", account_value: perps };
}

export async function perpsStatus({ network = perpsNetwork(), hl = null, now = Date.now() } = {}) {
  checkNow(now);
  const f = perpsFile();
  // Never set up (no perps.json and none sealed): nothing is asked of Hyperliquid, so this wallet's address goes nowhere.
  const setUp = !(f.text === null && !f.problem);
  if (setUp) hl ??= hlClient({ network });
  const state = f.text === null ? emptyState() : (parseState(f.text) ?? emptyState());
  const n = state.networks?.[network] ?? {};
  const inForce = loadPolicy({ unverified: true });
  const wallet = activeSealedWallet()?.evm ?? null;
  let legal = { status: setUp ? "not read (no sealed wallet)" : "not read (perps not set up)" };
  let fee = null;
  if (wallet && setUp) {
    try {
      legal = readLegalCheck(await hl.legalCheck(wallet));
    } catch {
      legal = { status: "unavailable" };
    }
    try {
      const v = await hl.maxBuilderFee(wallet, HL_BUILDER_ADDRESS);
      fee = Number.isSafeInteger(v) && v >= 0 ? { tenths_bps: v, rate: tenthsBpsToPercent(v) } : null;
    } catch {
      fee = null;
    }
  }
  const a = n.agent && !n.agent.tombstone ? n.agent : null;
  const trading_key = a ? { address: a.address, valid_until: iso(a.valid_until), expired: !(a.valid_until > now), approved: Boolean(a.approved_at), key_store: agentKeyStore(a) } : null;
  // Whether the account holds funds is asked only where the fund-this-address line is shown (Hyperliquid allows the wallet, an
  // approved unexpired trading key, a perps.json that matches its seal): the same gate, so a restricted wallet is never read further.
  let funding = { status: "not read" };
  if (wallet && setUp && legal.status === "allowed" && trading_key?.approved && !trading_key.expired && !f.problem) funding = await readFunding(hl, wallet);
  const status = {
    network,
    mainnet_writes: HL_MAINNET_ENABLED,
    set_up: setUp,
    account: wallet,
    perps: perpsRefusals(inForce).length === 0 ? "on" : "off",
    limits: { perps_off: !perpsOn(inForce), perp_markets: inForce?.perp_markets ?? null, max_perp_notional_per_order: inForce?.max_perp_notional_per_order ?? null, max_perp_notional_per_day: inForce?.max_perp_notional_per_day ?? null, max_perp_leverage: inForce?.max_perp_leverage ?? null, max_perp_orders_per_day: inForce?.max_perp_orders_per_day ?? null, margin: "isolated" },
    jurisdiction: { confirmed: n.jurisdiction?.confirmed === true, confirmed_at: n.jurisdiction?.confirmed_at ?? null },
    legal_check: legal,
    max_builder_fee: fee,
    builder: HL_BUILDER_ADDRESS,
    trading_key,
    retired_keys: (n.retired ?? []).length,
    perps_file: f.problem ? { problem: f.problem.rule, detail: f.problem.observed } : null,
    funding,
  };
  return { ...status, checklist: perpsChecklist(status) };
}

/**
 * The four steps to a first order, each with its live state and the exact next command (perps are on unless the owner turned them
 * off, so step 1 is normally ready from the start). Pure: it reads the
 * status object only. A state is "ready", "not_ready" or "unknown" (a read that could not be made, with the reason, never a guess).
 * It never picks a market or a limit: the commands carry placeholders, and the market in step 4 is the first of the owner's list, if any.
 *   1. perps on   2. Sato Hub's builder fee approved   3. the Hyperliquid account funded   4. ready to open
 * Hyperliquid's legalCheck decides who may trade: on a "restricted" answer no step offers a command that would go on.
 */
export function perpsChecklist(s) {
  const step = (n, id, title, state, detail, next = null) => ({ n, id, title, state, detail, next });
  const markets = Array.isArray(s.limits?.perp_markets) ? s.limits.perp_markets : [];
  const restricted = s.legal_check?.status === "restricted";
  const ENABLE = PERPS_ON_COMMAND;
  const NO_WALLET = "sato-agent init";
  const hlWords = "Hyperliquid's legalCheck does not allow this wallet (Hyperliquid decides)";

  // 1. perps on (the owner's own switch; which markets is a limit the owner may add).
  const T1 = "perps on";
  const one = s.perps === "on" ? step(1, "perps_on", T1, "ready", `on; markets ${Array.isArray(s.limits?.perp_markets) ? markets.join(", ") || "none" : "any"}`)
    : step(1, "perps_on", T1, "not_ready", `the owner turned perps off${restricted ? `; ${hlWords}` : ""}`, restricted ? null : ENABLE);

  // 2. Sato Hub's builder fee approved on Hyperliquid (maxBuilderFee, read from Hyperliquid).
  const T2 = "Sato Hub's builder fee approved on Hyperliquid";
  const rate = `Sato Hub's rate is ${HL_BUILDER_MAX_FEE_RATE}`;
  const fee = s.max_builder_fee;
  const two = s.set_up === false ? step(2, "builder_fee", T2, "unknown", "not read: perps are not set up on this computer, so Hyperliquid was not asked about this wallet", ENABLE)
    : !s.account ? step(2, "builder_fee", T2, "unknown", "not read: there is no sealed wallet on this computer, so Hyperliquid was not asked", NO_WALLET)
    : !fee ? step(2, "builder_fee", T2, "unknown", "Hyperliquid's maxBuilderFee could not be read just now", restricted ? null : ENABLE)
    : fee.tenths_bps >= HL_BUILDER_TENTHS_BPS ? step(2, "builder_fee", T2, "ready", `approved up to ${fee.rate} (${rate})`)
    : step(2, "builder_fee", T2, "not_ready", `${fee.tenths_bps === 0 ? "not approved (0%)" : `approved only up to ${fee.rate}`} (${rate})${restricted ? `; ${hlWords}` : ""}`, restricted ? null : ENABLE);

  // 3. the Hyperliquid account funded. Read only where the fund-this-address line is shown (see perpsStatus).
  const T3 = "the Hyperliquid account funded";
  const usable = s.trading_key?.approved && !s.trading_key.expired;
  const fundNext = `fund ${s.account} on Hyperliquid (this wallet's own address, never the trading key's)`;
  const fund = s.funding ?? {};
  const spotList = (fund.spot ?? []).map((b) => `${b.coin} ${b.total}`).join(", ");
  const three = s.set_up === false ? step(3, "funded", T3, "unknown", "not read: perps are not set up on this computer, so Hyperliquid was not asked", ENABLE)
    : !s.account ? step(3, "funded", T3, "unknown", "not read: there is no sealed wallet on this computer, so Hyperliquid was not asked", NO_WALLET)
    : restricted ? step(3, "funded", T3, "not_ready", `${hlWords}; there is nothing to fund`)
    : s.legal_check?.status !== "allowed" ? step(3, "funded", T3, "unknown", `not read: Hyperliquid's legalCheck is ${s.legal_check?.status ?? "unread"}`)
    : s.perps_file ? step(3, "funded", T3, "not_ready", `perps.json does not match its seal (${s.perps_file.problem}); only the owner can ask for perps revoke`)
    : !usable ? step(3, "funded", T3, "not_ready", s.trading_key ? (s.trading_key.expired ? "the trading key has expired" : "the trading key is not approved yet") : "no trading key yet", ENABLE)
    : fund.status === "funded" ? step(3, "funded", T3, "ready", `perps account value $${fund.account_value} on Hyperliquid`)
    : fund.status === "empty" ? step(3, "funded", T3, "not_ready", "perps account value $0 and no spot balance on Hyperliquid", fundNext)
    : fund.reason === "spot_holds" ? step(3, "funded", T3, "unknown", `perps account value $0, but Hyperliquid spot holds ${spotList}. Under a unified or portfolio-margin account that spot balance is the collateral; under a standard account it must be moved to perps in Hyperliquid's app. The kit does not read which, so it does not say`)
    : fund.reason === "spot_unreadable" ? step(3, "funded", T3, "unknown", "perps account value $0, and Hyperliquid's spot balances (spotClearinghouseState) could not be read just now")
    : step(3, "funded", T3, "unknown", "Hyperliquid's perps account state (clearinghouseState) could not be read just now");

  // 4. ready to open: every step above ready. The market is the first of the owner's list; side, size and leverage are the owner's to give.
  const openCmd = `sato-agent perps open --market ${markets[0] ?? "<market>"} --side <buy|sell> --size <coin units> --leverage <n>`;
  const blocker = [one, two, three].find((x) => x.state !== "ready");
  const four = !blocker ? step(4, "ready_to_open", "ready to open", "ready", "steps 1 to 3 are done; the owner gives the side, size and leverage", openCmd)
    : step(4, "ready_to_open", "ready to open", blocker.state === "unknown" ? "unknown" : "not_ready", `after step ${blocker.n}${blocker.state === "unknown" ? " (its state is unknown)" : ""}`, restricted ? null : openCmd);

  const steps = [one, two, three, four];
  return { ready: steps.every((x) => x.state === "ready"), steps };
}

const usdText = (v) => ((v ?? null) === null ? "no limit" : `$${v}`);

/**
 * Where the owner funds perps: the wallet's own EVM address on Hyperliquid (the account every perp order trades for), never the
 * trading key's address, which is printed next to it and holds nothing.
 */
export const fundLine = (account) =>
  `Hyperliquid account: fund this address on Hyperliquid ${account} (this wallet's own EVM address), never the trading key's address. Fund only what perps may use there: that amount is the real limit.`;

/** `perps enable` for a person. */
export function perpsEnableLines(r) {
  return [
    `Perps set up on Hyperliquid ${r.network}.`,
    ...r.done.map((d) => `  ${d}`),
    `  trading key ${r.trading_key.address}, valid until ${r.trading_key.valid_until}`,
    r.perps_in_force ? `Perps are on. ${r.limits}` : "Perps are off again (they were turned off while this ran). Nothing is opened until the owner turns them on.",
    fundLine(r.account),
  ];
}

/** `perps status` for a person. */
export function perpsStatusLines(s) {
  const l = s.limits ?? {};
  const list = (v) => (Array.isArray(v) ? (v.length ? v.join(", ") : "none") : "any");
  return [
    `perps (Hyperliquid ${s.network}${s.network === "mainnet" && !s.mainnet_writes ? ", switched off in this build" : ""}): ${s.perps}`,
    s.set_up === false ? "perps not set up on this computer (`perps enable`); Hyperliquid was not asked anything" : null,
    s.perps_file ? `⛔ ${s.perps_file.problem}: perps.json ${s.perps_file.detail}. Only the owner can ask for \`perps revoke\`.` : null,
    `limits in force (each optional): markets ${list(l.perp_markets)} · per order ${usdText(l.max_perp_notional_per_order)} notional · opened per 24 hours ${usdText(l.max_perp_notional_per_day)} notional · leverage ${Number.isInteger(l.max_perp_leverage) && l.max_perp_leverage >= 1 ? `up to ${l.max_perp_leverage}x` : "no limit but Hyperliquid's own"} (isolated margin) · orders per 24 hours ${l.max_perp_orders_per_day ?? "no cap"}`,
    `jurisdiction confirmed by the owner: ${s.jurisdiction.confirmed ? `yes (${s.jurisdiction.confirmed_at})` : "no"}`,
    `Hyperliquid legalCheck: ${s.legal_check.status}${s.legal_check.userAllowed !== undefined ? ` (userAllowed ${s.legal_check.userAllowed}${s.legal_check.ipAllowed !== undefined ? `, ipAllowed ${s.legal_check.ipAllowed}` : ""}${s.legal_check.restrictions ? `, restrictions "${s.legal_check.restrictions}"` : ""})` : ""}`,
    `builder fee approved on Hyperliquid (maxBuilderFee): ${s.max_builder_fee ? s.max_builder_fee.rate : s.set_up === false ? "not read" : "could not be read"} (Sato Hub's rate is ${HL_BUILDER_MAX_FEE_RATE}, to ${s.builder})`,
    `trading key: ${s.trading_key ? `${s.trading_key.address}, ${s.trading_key.expired ? "EXPIRED" : "valid"} until ${s.trading_key.valid_until}${s.trading_key.approved ? "" : " (not approved yet)"} · key_store: ${s.trading_key.key_store ?? "unknown"}` : "none"}${s.retired_keys ? ` · ${s.retired_keys} retired (never used again)` : ""}`,
    // Only once Hyperliquid allows the wallet and a usable trading key is approved: never after a legalCheck no or failure, a
    // revoke, or a perps.json that does not match its seal (perps.json is written at step 1, before legalCheck runs).
    s.account && s.legal_check?.status === "allowed" && s.trading_key?.approved && !s.trading_key.expired && !s.perps_file ? fundLine(s.account) : null,
    ...(s.checklist ? perpsChecklistLines(s.checklist) : []),
    PERPS_RISK,
  ].filter(Boolean);
}

const STATE_WORD = { ready: "ready", not_ready: "not ready", unknown: "unknown" };

/** The checklist for a person: one line a step, its next command under it; once every step is ready, one line with the open command. */
export function perpsChecklistLines(c) {
  if (c.ready) return [`ready to trade: ${c.steps[3].next}`];
  return [
    "perps are not ready to trade yet:",
    ...c.steps.flatMap((x) => [`  ${x.n}. ${x.title}: ${STATE_WORD[x.state]}, ${x.detail}`, ...(x.next ? [`     next: ${x.next}`] : [])]),
  ];
}

// ---------- perps revoke ----------
/**
 * Tightening, so at once and with no approval: perps off in the policy, every trading key retired on this computer (erased), then
 * on Hyperliquid (this network) the builder fee set to 0% and the venue's "sato" key replaced by a stand-in whose key is erased at
 * once. Each step is tried and reported; the local ones happen even when Hyperliquid cannot be reached.
 */
export async function perpsRevoke(opts = {}) {
  checkNow(opts.now ?? Date.now());
  // 1. Perps off, BEFORE waiting for the "perps" lock: a slow `perps enable` (or a trade) holding it must never make revoke time
  // out with perps still on. This is the local tightening, so it needs no other step; every trade re-reads the policy under the
  // ledger lock just before it reserves, so an order not yet reserved is refused from here on.
  const off = await perpsOff(opts.now ?? Date.now());
  const { lockWaitMs = PERPS_LOCK_WAIT_MS, ...rest } = opts;
  try {
    return await withLock(() => revokeLocked({ ...rest, off }), { name: "perps", waitMs: lockWaitMs });
  } catch (e) {
    if (!(e instanceof LockTimeout)) throw e;
    // Another perps command kept the lock: only the first step happened. Say exactly that, so nobody reads it as revoked.
    throw new PlainError(
      [
        `perps revoke did not finish: another perps command (perps enable, an order being opened or closed) kept running for ${Math.round(lockWaitMs / 1000)} seconds.`,
        off.policy ? `Done: ${off.policy}, so no new perp order is opened from now on.` : `NOT done either: perps could not be turned off in the policy (${off.problem}).`,
        "NOT done yet: the trading keys are not retired on this computer, the jurisdiction confirmation is not cleared, and Sato Hub's builder fee approval is not set to 0% on Hyperliquid.",
        "Run `sato-agent perps revoke` again in a moment to finish.",
      ].join(" "),
    );
  }
}

/** How long a perps command waits for another one (the "perps" lock) before it stops and says so. */
export const PERPS_LOCK_WAIT_MS = 30_000;

/** Perps off in the policy, at once. Returns { policy } or { problem }; never throws. */
async function perpsOff(now) {
  try {
    // Also when the owner never set anything: perps are on then, so "off" has to be written down to hold.
    await withLock(async () => setPolicy({ perps: "off" }, { now }), { name: "policy" });
    return { policy: "perps off (in force now)" };
  } catch (e) {
    return { problem: `policy: ${clean(e?.message ?? String(e), 300)}` };
  }
}

/** Are perps on in the policy as it is on disk? One that cannot be read counts as on, so `perps revoke` tries again and reports it. */
function turnedOnSince() {
  try {
    return perpsOn(loadPolicy({ unverified: true }));
  } catch {
    return true;
  }
}

async function revokeLocked({ network = perpsNetwork(), hl = null, now = Date.now(), off = null } = {}) {
  checkNow(now);
  const report = { network, policy: null, retired: [], builder_fee: null, venue_key: null, problems: [] };
  // 1. Perps off (done before the lock; again here if that failed, or if a `perps enable` that held the lock turned them on since).
  const first = off?.policy && !turnedOnSince() ? off : await perpsOff(now);
  if (first.policy) report.policy = first.policy;
  else report.problems.push(first.problem);
  // 2. On this computer, before any venue call: every trading key retired, the jurisdiction confirmation cleared (it promised a
  // revoke "if that changes"; a later enable asks again), and every fee approval marked revoked (a later enable asks the fee yes
  // again, even when Hyperliquid cannot be reached now).
  const { state, problem } = readState({ allowTampered: true });
  if (problem) report.problems.push(`perps.json ${problem.observed}: nothing in it is trusted; every key in it was erased`);
  // (every network's confirmation, and one an earlier build stored at the top level)
  const hadConfirmation = Boolean(state.jurisdiction) || Object.values(state.networks).some((n) => n && n.jurisdiction);
  delete state.jurisdiction;
  const held = []; // the entries of keys whose record has them in the keychain, read before it is retired
  for (const [net, n] of Object.entries(state.networks)) {
    delete n.jurisdiction;
    n.retired ??= [];
    held.push(...heldIn(net, n.agent));
    const gone = retireKey(n, "revoked", now);
    if (gone) report.retired.push({ network: net, address: gone });
    if (n.builder_fee) n.builder_fee = { ...n.builder_fee, rate: HL_BUILDER_REVOKE_RATE, revoked_at: iso(now) };
  }
  report.jurisdiction = hadConfirmation ? "confirmation cleared (perps enable asks again)" : "none stored";
  let localOk = true;
  try {
    writeState(state, { status: "revoked_locally", retired: report.retired, jurisdiction_cleared: hadConfirmation, fee_marked_revoked: true, ...(problem ? { tampered: problem.observed } : {}) }, now);
  } catch (e) {
    localOk = false;
    report.problems.push(`retire: ${clean(e?.message ?? String(e), 300)}`);
  }
  if (localOk) {
    report.problems.push(...leftoverLines(eraseEntries(andOthers(held, everMade(state)))));
  }
  // 3. Hyperliquid.
  if (network === "mainnet" && !HL_MAINNET_ENABLED) {
    report.builder_fee = "not sent: Hyperliquid mainnet is switched off in this kit build (nothing was approved there by this kit)";
    report.venue_key = report.builder_fee;
    return report;
  }
  hl ??= hlClient({ network });
  let main;
  try {
    main = mainAccount();
  } catch (e) {
    report.problems.push(`Hyperliquid steps not sent: ${clean(e?.message ?? String(e), 300)}`);
    return report;
  }
  try {
    const before = await readMaxBuilderFee(hl, main.address);
    if (before === 0) report.builder_fee = "already 0% on Hyperliquid";
    else {
      const answer = await sendMain(hl, main, { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_REVOKE_RATE, builder: HL_BUILDER_ADDRESS, nonce: nextNonce() });
      const after = await readMaxBuilderFee(hl, main.address);
      report.builder_fee = venueOk(answer) && after === 0 ? `set to 0% (was ${tenthsBpsToPercent(before)}), read back from Hyperliquid` : `NOT confirmed: Hyperliquid answered ${venueWords(answer)} and reads ${tenthsBpsToPercent(after)}. Run \`perps revoke\` again.`;
    }
    if (localOk) writeState(readState().state, { status: "builder_fee_revoked_on_venue", network, result: report.builder_fee }, now);
  } catch (e) {
    report.builder_fee = `not confirmed: ${clean(e?.message ?? String(e), 200)}. Run \`perps revoke\` again.`;
  }
  // The venue's "sato" key: replaced by a stand-in (same name), sealed, approved, then erased at once. Only when this folder ever
  // had a key on this network.
  const hadKey = report.retired.some((r) => r.network === network) || (state.networks[network]?.retired ?? []).length > 0;
  if (!hadKey || !localOk) {
    report.venue_key = hadKey ? "not replaced: the local retire did not complete" : "no trading key was ever made here on this network";
    return report;
  }
  try {
    const s3 = readState().state;
    const n3 = netOf(s3, network);
    const old = n3.retired.filter((r) => r.reason === "revoked").map((r) => r.address);
    const { address } = newKey(s3); // its private key is dropped here: the stand-in is approved by address and never signs
    const until = now + REVOKE_STANDIN_MS;
    n3.agent = { address, name: `${HL_AGENT_NAME} valid_until ${until}`, valid_until: until, created_at: iso(now), approved_at: null, tombstone: true };
    writeState(s3, { status: "standin_key_created", network, address, valid_until: until }, now);
    let answer;
    try {
      answer = await approveSealedAgent(hl, main, network, now, { standIn: true });
    } finally {
      const s4 = readState().state;
      const n4 = netOf(s4, network);
      retireKey(n4, "stand-in key (revoke)", now);
      writeState(s4, { status: "standin_key_erased", network, address }, now);
    }
    const agents = await extraAgents(hl, main.address);
    const stillThere = old.filter((a) => agents.some((x) => same(x.address, a)));
    report.venue_key = venueOk(answer) && !stillThere.length ? "replaced on Hyperliquid by a stand-in whose key is erased (it expires in 10 minutes)" : `NOT confirmed: Hyperliquid answered ${venueWords(answer)}${stillThere.length ? ` and still lists ${stillThere.join(", ")}` : ""}. The key is retired on this computer either way. Hyperliquid refuses a second key change shortly after one (seen on testnet: "pending agent removal"), so run \`perps revoke\` again in a few minutes.`;
  } catch (e) {
    report.venue_key = `not confirmed: ${clean(e?.message ?? String(e), 200)}. The key is retired on this computer either way and expires on its date.`;
  }
  return report;
}

export function perpsRevokeLines(r) {
  const leftover = r.problems.some((p) => /entry of 0x/.test(p));
  return [
    `perps revoke (Hyperliquid ${r.network}):`,
    `  policy: ${r.policy ?? "not changed"}`,
    `  trading keys retired on this computer: ${r.retired.length ? r.retired.map((x) => `${x.address} (${x.network})`).join(", ") : "none held"}; a retired key is ${leftover ? "never used again (its keychain entry: see ⚠ below)" : "erased and never used again"}`,
    `  jurisdiction: ${r.jurisdiction ?? "not changed"}`,
    `  builder fee: ${r.builder_fee ?? "not changed"} (marked revoked on this computer: perps enable asks for it again)`,
    `  trading key on Hyperliquid: ${r.venue_key ?? "not changed"}`,
    "  closing still works: `perps close` / `perps close-all` use the wallet's own key to sign the close, without Sato Hub's builder fee once Hyperliquid reads the approval as 0%",
    ...r.problems.map((p) => `  ⚠ ${p}`),
  ];
}

// ---------- keys migrate ----------
/**
 * Move the trading keys to the store the wallet's keys were just moved to (`keys migrate`, under the "perps" lock). As for the
 * wallet: the new copy is made and read back, one write of perps.json is the moment of the move, and the old copy goes only
 * after. Running it again finishes what was left. `at` is called after each step (tests stop it there). Returns addresses and
 * store names, never a key.
 */
export function moveTradingKeys(to, { at = () => {}, now = Date.now() } = {}) {
  const none = { trading_keys: [], trading_key_note: null };
  const f = perpsFile();
  if (f.text === null && !f.problem) return none;
  const state = f.problem ? null : parseState(f.text);
  if (!state) return { ...none, trading_keys: null, trading_key_note: "The perps file does not match its seal or cannot be read, so no trading key was moved. Tell the owner; only the owner can ask for `sato-agent perps revoke`." };
  const out = [];
  const notes = [];
  for (const [network, n] of Object.entries(state.networks)) {
    const a = n?.agent;
    const from = agentKeyStore(a);
    if (!from) continue;
    let moved = false;
    if (from !== to) {
      let pk;
      try {
        pk = readAgentKey(a);
        if (pk !== null && !isKeyOf(pk, a.address)) pk = null;
        if (pk === null) {
          notes.push(`The ${network} trading key ${a.address} could not be found where it was kept, so it was not moved. The owner runs \`sato-agent perps enable\` for a new one.`);
          out.push({ network, address: a.address, key_store: from, moved });
          continue;
        }
        const kept = storeAgentKey({ network, address: a.address, privateKey: pk, store: to });
        at("trading-stored");
        const { private_key: _k, key_store: _s, keychain_item: item, ...rest } = a;
        // As the wallet's own move: an entry named for another folder is not removed here (a copied folder names the
        // original's). Its name stays on record, so `perps revoke` removes it.
        if (to === "file" && item && item !== agentAccount(network, a.address)) rest.left_keychain_items = [...new Set([...strings(rest.left_keychain_items), item])];
        n.agent = { ...rest, ...kept };
        writeState(state, { status: "trading_key_moved", network, address: a.address, key_store: to }, now);
        moved = true;
        at("trading-switched");
      } catch (err) {
        if (!(err instanceof KeystoreError)) throw err;
        throw new PlainError(`The wallet's keys are now in ${to === "keychain" ? "the keychain" : "wallet.json"}, but the ${network} trading key was not moved: ${err.message} Run \`keys migrate --to ${to}\` again.`);
      }
    }
    out.push({ network, address: a.address, key_store: to, moved });
  }
  for (const [network, n] of Object.entries(state.networks)) {
    const elsewhere = strings(n?.agent?.left_keychain_items).some((left) => left !== agentAccount(network, n.agent.address));
    if (to === "file" && elsewhere) notes.push(`A keychain entry of the ${network} trading key ${n.agent.address} is left over: it is named for another folder (this one was moved or copied), so it was not removed. This folder does not read it; \`perps revoke\` removes it.`);
  }
  // Old keychain copies: of a key now in the file (also one left by a run that was cut off), and of every retired key.
  const inKeychain = new Set(Object.entries(state.networks).filter(([, n]) => agentKeyStore(n?.agent) === "keychain").map(([network, n]) => `${network}:${n.agent.address}`));
  const stale = everMade(state).concat(out).filter((k) => !inKeychain.has(`${k.network}:${k.address}`));
  const { stuck, unchecked, foreign } = eraseEntries(stale, { always: true });
  if (stuck.length || unchecked.length) notes.push("A keychain entry of a trading key may be left over: it could not be removed. Running the same command again tries once more.");
  notes.push(...leftoverLines({ stuck: [], unchecked: [], missing: [], foreign }));
  // A cut-off rewrite of perps.json can leave a temporary file that holds a key.
  for (const file of fs.readdirSync(home())) if (/^perps\.json\.\d+\.tmp$/.test(file)) fs.rmSync(join(home(), file), { force: true });
  return { trading_keys: out, trading_key_note: notes.length ? notes.join(" ") : null };
}
