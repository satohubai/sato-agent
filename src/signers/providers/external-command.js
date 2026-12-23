// Any other wallet, connected through a command the owner names: a wallet's own CLI wrapped in a few lines, a signing service, an
// exchange tool. Nothing of it is bundled. The kit runs the command with a fixed argument list and no shell, writes one JSON
// request to its input, and accepts one JSON outcome from its output. What comes back is checked like any signer's answer
// (src/signers/verify.js) before anything is broadcast. The protocol is in docs/wallets.md.
//
// SATO_AGENT_EXTERNAL_SIGNER is the path of a JSON file: { "evm": {…}, "svm": {…} }. Whoever can edit that file chooses what
// this machine runs for a signature, so it is refused when others on the machine can write it.

import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { getBase64Encoder, isAddress as isSvmAddress } from "@solana/kit";
import { isAddress as isEvmAddress } from "viem";
import { evmChainKeys, getChain } from "../../chains.js";
import { assertNotStopped } from "../../stop.js";
import { createAdapter, DEFAULT_TIMEOUT_MS, refused } from "../adapter.js";
import { jsonSafe, refusal } from "./common.js";

export const CONFIG_ENV = "SATO_AGENT_EXTERNAL_SIGNER";
export const SCHEMA = "sato-agent.signer-command/v1";
const OPS = { signTx: "tx", sendTx: "send", signTypedData: "typed", signMessage: "message" };
const CUSTODY = ["local", "provider", "owner-device", "app"];
const APPROVAL = ["none", "per-tx", "over-policy"];
const FIELDS = ["command", "address", "ops", "custody", "approval", "chains", "timeout_ms", "env"];
const MAX_OUTPUT = 1_000_000;
/** An argument that looks like a key: 64+ hex, a long base58 secret, or a PEM block. */
const KEY_LIKE = /(^|[^0-9a-fA-F])(0x)?[0-9a-fA-F]{64}([^0-9a-fA-F]|$)|[1-9A-HJ-NP-Za-km-z]{85,}|PRIVATE KEY-----|(sk|secret|token|password)[=:]\S{8,}/;

/** The answer's keys, by status. Anything else in it is refused. */
const SHAPES = {
  signed: ["status", "payload"],
  sent: ["status", "ref"],
  awaiting_approval: ["status", "ref"],
  refused: ["status", "by", "reason"],
  dispatch_unknown: ["status", "ref"],
};

/** The checked settings for one family, or a refusal that says what is wrong with them. */
export function readConfig(family, env = process.env) {
  const path = env[CONFIG_ENV]?.trim();
  if (!path) return refusal(`external-command is not set up: set ${CONFIG_ENV} to the path of its JSON file`, ["credentials"]);
  let all;
  try {
    if (statSync(path).mode & 0o022) return refusal(`the file in ${CONFIG_ENV} can be written by other users of this machine; make it yours only (chmod 600)`);
    all = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refusal(`the file in ${CONFIG_ENV} could not be read as JSON`);
  }
  const c = all?.[family];
  const bad = (what) => refusal(`the ${family} entry in ${CONFIG_ENV} ${what}`);
  if (!c || typeof c !== "object") return bad("is missing");
  if (Object.keys(c).some((k) => !FIELDS.includes(k))) return bad(`has a field the kit does not know (known: ${FIELDS.join(", ")})`);
  if (!Array.isArray(c.command) || !c.command.length || !c.command.every((a) => typeof a === "string") || !isAbsolute(c.command[0])) return bad("needs command: a list that starts with the program's full path");
  if (c.command.some((a) => KEY_LIKE.test(a))) return bad("has what looks like a key or a secret in its command; pass it by environment variable (env) instead");
  if (typeof c.address !== "string" || !(family === "evm" ? isEvmAddress(c.address) : isSvmAddress(c.address))) return bad("needs address: the account that signs");
  if (!Array.isArray(c.ops) || !c.ops.length || !c.ops.every((o) => Object.hasOwn(OPS, o))) return bad(`needs ops: any of ${Object.keys(OPS).join(", ")}`);
  if (family === "svm" && c.ops.includes("signTypedData")) return bad("cannot list signTypedData: Solana has no typed data");
  const custody = c.custody ?? "app";
  const approval = c.approval ?? "none";
  if (!CUSTODY.includes(custody) || !APPROVAL.includes(approval)) return bad(`has a custody or approval the kit does not know`);
  const known = (family === "evm" ? evmChainKeys() : ["solana"]).map((k) => getChain(k).caip2);
  const chains = c.chains ?? known;
  if (!Array.isArray(chains) || !chains.every((x) => known.includes(x))) return bad("names a chain (CAIP-2) the kit does not know");
  const pass = c.env ?? [];
  if (!Array.isArray(pass) || !pass.every((n) => /^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(n))) return bad("needs env to be a list of variable names");
  const timeoutMs = c.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) return bad("needs timeout_ms between 1000 and 600000");
  return { command: [...c.command], address: c.address, ops: [...c.ops], custody, approval, chains, env: pass, timeoutMs };
}

/** What the command gets of this process's environment: enough to run, and the names the owner listed. */
function childEnv(names, env) {
  return Object.fromEntries(["PATH", "HOME", "LANG", ...names].filter((n) => env[n] !== undefined).map((n) => [n, env[n]]));
}

/** Run the command once. { code, stdout } after it ran; `notRun` when it could not be started. Its stderr is dropped. */
function runCommand(config, input, env) {
  return new Promise((resolve, reject) => {
    const [file, ...args] = config.command;
    const child = execFile(file, args, { env: childEnv(config.env, env), timeout: config.timeoutMs, maxBuffer: MAX_OUTPUT, killSignal: "SIGKILL", windowsHide: true }, (err, stdout) => {
      if (err && typeof err.code === "string" && ["ENOENT", "EACCES", "ENOEXEC"].includes(err.code)) return resolve({ notRun: true });
      if (err) return reject(Object.assign(new Error("the signer command failed"), { name: err.killed ? "TimeoutError" : "CommandFailed" }));
      return resolve({ stdout });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function wire(kind, request) {
  const base64 = (b) => Buffer.from(b).toString("base64");
  if (request instanceof Uint8Array) return { base64: base64(request) };
  if (request?.transaction instanceof Uint8Array) return { base64: base64(request.transaction), partial: request.partial === true };
  return jsonSafe(request);
}

/** The one outcome in the command's output. Throws BadAnswer on anything else: extra text, extra fields, another shape. */
function outcomeOf(stdout, family) {
  const bad = () => Object.assign(new Error("the signer command's answer is not one outcome"), { name: "BadAnswer" });
  try {
    const answer = JSON.parse(stdout.trim());
    const allowed = answer && typeof answer === "object" && !Array.isArray(answer) && SHAPES[answer.status];
    if (!allowed || Object.keys(answer).some((k) => !allowed.includes(k))) throw bad();
    if (answer.status !== "signed") return answer;
    if (typeof answer.payload !== "string") throw bad();
    return { status: "signed", payload: family === "evm" ? answer.payload : new Uint8Array(getBase64Encoder().encode(answer.payload)) };
  } catch {
    throw bad(); // text that is not JSON, or bytes that are not base64, is as unreadable as a wrong shape
  }
}

/** The adapter for checked settings. `run` is the process runner (a fake in tests). */
export function externalCommandAdapter({ family, config, env = process.env, run = runCommand, timeoutMs }) {
  // `exempt` is the kit's own mark (this request goes on while the owner's stop is on) and is not sent to the command.
  const call = async (op, payload, { exempt, ...ids }) => {
    const input = JSON.stringify({ schema: SCHEMA, op, family, address: config.address, ...ids, payload });
    if (!exempt) assertNotStopped();
    const { notRun, stdout } = await run(config, input, env);
    if (notRun) return refused("the signer command could not be started; nothing was signed or sent");
    return outcomeOf(stdout, family);
  };
  const ops = Object.fromEntries(config.ops.map((op) => [OPS[op], (request, ctx) => call(op, wire(OPS[op], request), ctx)]));
  if (config.ops.includes("sendTx") || config.approval !== "none") ops.lookup = (ref) => call("lookup", { ref }, {});
  return createAdapter({
    id: "external-command",
    family,
    address: () => config.address,
    chains: config.chains,
    custody: config.custody,
    approval: config.approval,
    limits: () => [{ enforcedBy: "provider", kind: "per-tx", value: "not confirmed: the kit cannot read this wallet's own rules" }],
    facts: {
      key_held_by: `whatever the command reaches; declared by the owner as "${config.custody}"`,
      rules_changed_by: "whoever controls that wallet, and whoever can edit the command or its settings file",
      submits: config.ops.includes("sendTx") ? "the command can send by itself (sendTx)" : "signs only; the kit broadcasts",
      query_pending: "the command is asked again with op \"lookup\" and the reference",
      cancel: "in that wallet's own tools",
      revoke: `remove ${CONFIG_ENV} from the environment, and revoke the command's access in that wallet's own tools`,
    },
    ops,
    timeoutMs: timeoutMs ?? config.timeoutMs + 1000,
  });
}

/** From the environment: the adapter, or a refusal. */
export async function openExternalCommand(family, { env = process.env } = {}) {
  const config = readConfig(family, env);
  return config.status === "refused" ? config : externalCommandAdapter({ family, config, env });
}
