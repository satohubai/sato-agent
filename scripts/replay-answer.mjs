#!/usr/bin/env node
// Runs swap answers from Sato Hub through the checks of released versions of this kit, offline, and says which accept them.
//
//   node scripts/replay-answer.mjs --print-base evm > base.json          the recorded trade every EVM case is built around
//   node scripts/replay-answer.mjs --cases cases.json --kit v0.6.3 --kit v0.7.4 --kit .
//
// Sato Hub's CI runs this before a change to its answers goes live, so that no installed kit starts refusing trades because of it.
//
// `cases.json` is an array. A case is { name, chain: "base" | "solana", answer } or { name, chain, patch, remove }:
//   answer   the whole answer as Sato Hub would send it, unsigned
//   patch    fields laid over the base answer (top level only); `remove` names fields taken out of it
// The trade is fixed, because its calldata and simulation were recorded: 100 USDC to ETH on Base (the wallet, the amounts and `tx` are
// in --print-base evm), and 11 USDC to SOL on Solana, where the answer carries the disclosure only and the kit builds the transaction.
//
// `--kit` is a git tag of this repository or a folder ("." is the working copy). Each one runs in its own process with its own source
// and its own recorded fixtures. Every connection is refused, the answers are signed with a key made for the run, the state folder is a
// temporary one, and no transaction is ever signed.
//
// Prints one JSON line per kit and case: { kit, version, case, verdict: "accept" | "refuse" | "error", rules, message },
// and `warnings` ("severity:code") for a swap on Base that was accepted. No warning on Solana: only the first check is replayed there.
// Exit 0 when every case ran, whatever the verdicts; 1 when one could not be run (`verdict: "not_run"`).

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");
const USAGE = "usage: replay-answer.mjs --cases <file> --kit <tag|folder> [--kit ...] | --print-base <evm|solana>";
const HUB_FEE_WALLET = "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9";

const args = process.argv.slice(2);
const all = (name) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const fail = (m) => { process.stderr.write(`${m}\n`); process.exit(1); };

if (args[0] === "--child") await child(args[1], args[2]);
else if (args[0] === "--print-base") await printBase(args[1]);
else parent();

function parent() {
  const [cases] = all("--cases");
  const kits = all("--kit");
  if (!cases || !kits.length) fail(USAGE);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "sato-agent-replay-"));
  let bad = false;
  try {
    for (const kit of kits) {
      const dir = folderOf(kit, scratch);
      const home = fs.mkdtempSync(path.join(scratch, "home-"));
      const r = spawnSync(process.execPath, [SELF, "--child", dir, path.resolve(cases)], {
        encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH, HOME: home, TMPDIR: scratch, SATO_AGENT_HOME: path.join(home, "agent"), SATO_AGENT_KEYSTORE: "file", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/" },
      });
      const lines = String(r.stdout).split("\n").filter((l) => l.startsWith('{"replay":'));
      if (r.status !== 0 || !lines.length) {
        bad = true;
        console.log(JSON.stringify({ kit, version: null, case: null, verdict: "not_run", rules: [], message: String(r.stderr || r.error?.message || "no output").trim().slice(0, 600) }));
      }
      for (const l of lines) {
        const row = JSON.parse(l).replay;
        if (row.verdict === "not_run") bad = true;
        console.log(JSON.stringify({ kit, ...row }));
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(bad ? 1 : 0);
}

/** A tag is unpacked from this repository into the run's own folder, beside this copy's installed packages. */
function folderOf(kit, scratch) {
  if (fs.existsSync(path.join(path.resolve(kit), "package.json"))) return path.resolve(kit);
  if (!/^v\d+\.\d+\.\d+$/.test(kit)) fail(`--kit ${kit}: neither a folder with a package.json nor a version tag such as v0.7.4`);
  const dir = path.join(scratch, kit);
  fs.mkdirSync(dir);
  const tar = path.join(scratch, `${kit}.tar`);
  execFileSync("git", ["-C", ROOT, "archive", "--format=tar", "-o", tar, `refs/tags/${kit}`]);
  execFileSync("tar", ["-xf", tar, "-C", dir]);
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}

async function solanaBase(imp) {
  const { WSOL_MINT } = await imp("src/swap/solana.js");
  const { USDC_MINT } = await imp("src/solana.js");
  return {
    mode: "recommend", chain: "Solana", token_in: USDC_MINT, token_out: WSOL_MINT, amount_in: "11000000", venue: "jupiter-aggregator",
    sato_fee_bps: 15, sato_fee_tier: "major", sato_fee_side: "in", sato_fee_token: USDC_MINT, disclosure: "fee", route_id: "rt_replay00001",
    gate: { verdict: "caution", refusals: [], policy_id: null, policy_version: null }, checked_at: new Date().toISOString(),
  };
}

async function evmBase(imp) {
  const H = await imp("test/swap-evm-helpers.js");
  return { ...H.satoResponse("usdc-to-eth", { feeSide: "in" }), sato_fee_recipient: HUB_FEE_WALLET };
}

async function printBase(which) {
  if (!["evm", "solana"].includes(which)) fail(USAGE);
  const imp = (p) => import(pathToFileURL(path.join(ROOT, p)));
  const body = await (which === "evm" ? evmBase : solanaBase)(imp);
  delete body.meta;
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  process.exit(0);
}

async function child(dir, casesFile) {
  // Nothing leaves this computer: not a fetch, not a socket.
  const blocked = () => { throw new Error("network blocked in replay"); };
  globalThis.fetch = async () => blocked();
  net.Socket.prototype.connect = blocked;

  const imp = (p) => import(pathToFileURL(path.join(dir, p)));
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const say = (row) => process.stdout.write(`${JSON.stringify({ replay: { version, ...row } })}\n`);

  const { freshHome, raisesInForce } = await imp("test/helpers.js");
  freshHome();
  const H = await imp("test/swap-evm-helpers.js");
  const evm = await imp("src/swap/evm.js");
  const { verifyHubSignature } = await imp("src/hub-signature.js");
  const policy = await imp("src/policy.js");
  const { initWallet } = await imp("src/wallet.js");
  const { prepareSwap } = await imp("src/swap/run.js");
  initWallet();
  // Versions before v0.6.6 refuse every spend until limits are set, so all get the same ones, well above the trade.
  (raisesInForce ? raisesInForce(policy.setPolicy) : policy.setPolicy)({ chains: "base,solana", perTx: "200", perDay: "300", swapSlippageBps: "100" });

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  const kid = crypto.createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 8);
  const trust = { jwks: { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x }] }, pinned: { [kid]: x } };
  const canon = (v) => (v === null || typeof v !== "object" ? JSON.stringify(v)
    : Array.isArray(v) ? `[${v.map((i) => canon(i === undefined ? null : i)).join(",")}]`
      : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`);
  const signed = (body) => {
    const b = JSON.parse(JSON.stringify(body));
    b.meta = { ...(b.meta ?? {}) };
    delete b.meta.signature;
    const signed_at = new Date().toISOString();
    const sig = crypto.sign(null, Buffer.from(`${signed_at}\n${canon(b)}`), privateKey).toString("base64url");
    b.meta.signature = { alg: "EdDSA", kid, sig, signed_at, jwks_url: "https://satohub.ai/.well-known/jwks.json" };
    return b;
  };
  const verifySignature = (body) => verifyHubSignature(body, { ...trust, maxAgeMs: 120_000 });

  const checkEvm = async (body) => {
    const intent = evm.parseIntent({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 });
    intent.taker = H.SENDER;
    const plan = await evm.verifyBaseSwapPlan(body, intent, { verifySignature, simulate: H.replay(H.recordedSimulation("usdc-to-eth")), readAllowance: async () => 0n });
    // Since v0.8.0 what a swap is flagged for comes back on the plan: `info` is shown, `caution` and `high` ask the owner.
    return (plan?.findings ?? []).map((f) => `${f.severity}:${f.code}`);
  };
  const checkSolana = async (body) => {
    let accepted = false;
    try {
      await prepareSwap({ chain: "solana", from: "USDC", to: "SOL", amount: "11" }, {
        oraclePrice: async () => ({ asset: "SOL", usd: 110, updated_at: new Date().toISOString(), age_s: 60, source: "replay" }),
        callTool: async () => ({ structured: body, isError: false }),
        verifySignature,
        // Reached only once the answer has been accepted: from here the kit builds the trade itself.
        planSolanaSwap: async () => { accepted = true; throw new Error("accepted"); },
      });
    } catch (err) {
      if (!accepted) throw err;
    }
  };

  for (const c of JSON.parse(fs.readFileSync(casesFile, "utf8"))) {
    const solana = c.chain === "solana";
    if (!c.name || !["base", "solana"].includes(c.chain)) { say({ case: c.name ?? null, verdict: "not_run", rules: [], message: 'a case needs a name and chain "base" or "solana"' }); continue; }
    const body = c.answer ?? { ...(await (solana ? solanaBase : evmBase)(imp)), ...c.patch };
    for (const k of c.remove ?? []) delete body[k];
    try {
      const warnings = await (solana ? checkSolana : checkEvm)(signed(body));
      say({ case: c.name, verdict: "accept", rules: [], ...(warnings ? { warnings } : {}), message: null });
    } catch (err) {
      const refusals = Array.isArray(err?.refusals) ? err.refusals : null;
      const rules = refusals ? refusals.map((r) => r.rule) : typeof err?.code === "string" ? [err.code] : [];
      say({ case: c.name, verdict: refusals ? "refuse" : "error", rules, message: (refusals ? refusals.map((r) => r.message).join(" / ") : String(err?.message)).slice(0, 600) });
    }
  }
  process.exit(0);
}
