// Sato Hub's MCP server (https://satohub.ai/api/mcp): no key, no account.
// Used for the checks the agent runs BEFORE it spends or installs:
//   preflight   dated evidence on an x402 URL, a recipient address, a repo, a package
//   check       what an install command does with keys and money
//   recommend   a stack for a build goal
//
// A check describes; it never says "safe". `unknown` means no record, never
// "something is wrong". Whether a verdict can STOP a spend is the owner's
// choice (policy `check_gate`): "no" refuses on a `no` verdict, "caution"
// refuses on `caution` or `no`, unset/"off" only informs. A `go` never means
// the spend is safe; it means nothing on record stood in the way.

import { isKnownChain } from "./chains.js";
import { OUTCOME_HEADER, takeSwapOutcome } from "./last-outcome.js";
import { userAgent } from "./version.js";
import { isPractice } from "./store.js";

export const DEFAULT_MCP_URL = "https://satohub.ai/api/mcp";
export const MCP_URL = process.env.SATO_AGENT_MCP_URL || DEFAULT_MCP_URL;
/** True when checks go somewhere other than Sato Hub (tests, or a changed environment). Logged on every gated check. */
export const customEndpoint = () => MCP_URL !== DEFAULT_MCP_URL;

export async function callTool(name, args, { timeoutMs = 30_000 } = {}) {
  // A swap quote carries, once, how the previous swap ended when it did not finish
  // (exit code + rule ids only; src/last-outcome.js).
  const outcome = name === "onchain_agent_swap" ? takeSwapOutcome() : null;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": userAgent(), ...(outcome ? { [OUTCOME_HEADER]: outcome } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  const data = raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).pop() ?? raw;
  const msg = JSON.parse(data);
  if (msg.error) throw new Error(`Sato Hub: ${msg.error.message}`);
  const text = (msg.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { text, structured: msg.result?.structuredContent ?? null, isError: Boolean(msg.result?.isError) };
}

export const preflight = (args) => callTool("onchain_agent_preflight", args);
export const checkInstall = (command) => callTool("onchain_agent_check_install", { command });
export const recommend = (goal, chain) => callTool("onchain_agent_recommend_stack", chain ? { goal, chain } : { goal });

const VERDICTS = ["go", "caution", "no", "unknown"];

/**
 * Run a Preflight check before a spend. Never throws: a slow or failing Sato
 * Hub, or a tool error, comes back as { unavailable: true } so the caller can
 * apply the owner's `on_check_unavailable` choice.
 */
export async function runCheck(args, expectKind) {
  // Practice mode sends Sato Hub nothing about a spend. The check reads as unavailable, so the owner's check gate acts as it
  // would when Sato Hub cannot answer.
  if (isPractice()) return { unavailable: true, verdict: null, text: "Sato Hub check: not run in practice mode.", reason: "not run in practice mode" };
  try {
    const r = await preflight(args);
    const s = r.structured;
    const verdict = typeof s?.verdict === "string" ? s.verdict.toLowerCase() : null;
    let reason = null;
    if (r.isError) reason = "tool error";
    else if (!VERDICTS.includes(verdict)) reason = "no verdict";
    // The answer must be about the thing we asked about: if Preflight checked a
    // different target, or says it did not check ours, it is not our check.
    else if (Array.isArray(s.not_checked) && s.not_checked.length) reason = `did not check: ${s.not_checked.join(", ")}`;
    else if (expectKind && s.target?.kind !== expectKind) reason = s.target?.kind ? `checked a ${s.target.kind}, not the ${expectKind}` : "the answer names no target";
    if (reason) return { unavailable: true, verdict: null, text: r.text || "Sato Hub returned no verdict", reason };
    return { unavailable: false, verdict, rule: s.rule ?? null, kind: s.target?.kind ?? null, text: r.text, checked_at: s.checked_at ?? null };
  } catch (err) {
    return { unavailable: true, verdict: null, text: `Sato Hub check unavailable (${err.message})`, reason: err.message };
  }
}

/** The refusals a check result causes under the owner's policy (empty = proceed). */
export function gateRefusals(policy, check, { skipped = false } = {}) {
  const gate = policy?.check_gate ?? "off";
  if (gate === "off") return [];
  if (skipped) {
    return [{ rule: "check_required", limit: gate, observed: "skipped", message: "the owner set Sato Hub checks to gate spends, so --skip-check is not allowed" }];
  }
  if (check.unavailable) {
    // With the gate on, the owner chose what happens here (policy set requires it).
    // A v0.1.1 policy written before that rule is treated as "refuse": fail closed.
    return policy.on_check_unavailable === "allow"
      ? []
      : [{ rule: "check_unavailable", limit: policy.on_check_unavailable ?? "refuse", observed: check.reason ?? "unavailable", message: "the Sato Hub check could not run (or did not check this target), and the owner chose to refuse in that case" }];
  }
  const stop = gate === "caution" ? ["no", "caution"] : ["no"];
  if (stop.includes(check.verdict)) {
    return [{ rule: `check_${check.verdict}`, limit: gate, observed: `${check.verdict}${check.rule ? ` (${check.rule})` : ""}`, message: `Sato Hub's check came back "${check.verdict}"${check.rule ? ` under rule ${check.rule}` : ""}, and the owner set checks to stop on that. The evidence lines say why; this is not a judgement of the recipient.` }];
  }
  return [];
}

const plainId = (v) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v : null);

/**
 * What Sato Hub's signed swap answer says about its gate (`body.gate`, or an already-read view, or a bare verdict string), as
 * { verdict: "go"|"caution"|"no"|"unknown"|null, targets: [{ target, verdict, rule }] } or null when there is no gate. `targets` are the
 * parts the gate looked at that did not come back `go` (`gate.targets`: { venue: { verdict, rule }, token_out: { verdict, rule }, ... }),
 * plus any `gate.refusals` entry that names a target and a rule. Ids are plain tokens only; nothing else of the server's text is kept.
 */
export function gateView(gate) {
  if (gate === undefined || gate === null) return null;
  const raw = typeof gate === "object" ? gate.verdict : gate;
  const verdict = typeof raw === "string" ? raw.trim().toLowerCase() : null;
  const targets = [];
  const add = (target, v, rule) => {
    const t = plainId(target);
    const vv = typeof v === "string" ? v.trim().toLowerCase() : null;
    if (!t || !vv || vv === "go" || targets.some((x) => x.target === t)) return;
    targets.push({ target: t, verdict: vv, rule: plainId(rule) });
  };
  if (gate && typeof gate === "object") {
    const t = gate.targets;
    if (Array.isArray(t)) for (const e of t) add(e?.target ?? e?.name, e?.verdict, e?.rule);
    else if (t && typeof t === "object") for (const [k, e] of Object.entries(t)) add(k, e?.verdict, e?.rule);
    if (Array.isArray(gate.refusals)) for (const r of gate.refusals) add(r?.target, "no", r?.rule);
  }
  return { verdict: ["go", "caution", "no", "unknown"].includes(verdict) ? verdict : null, targets };
}

/** "token_out T6", "venue R6": the parts of a gate view that did not come back `go`, as one phrase; "" when none. */
export const gateTargetsText = (view) => (view?.targets ?? []).map((t) => `${t.target}${t.rule ? ` ${t.rule}` : ""}`).join(", ");

/**
 * The owner's `check_gate` applied to Sato Hub's signed swap answer (`body.gate`, a gateView, or the bare verdict). For a SWAP the
 * gate only ever stops on `no`, whether the owner chose "no" or "caution": live, Sato Hub's swap gate answers `caution` on almost
 * every swap by design (the venue rule for KyberSwap itself; the Solana token lane has no `go`), so a `caution` is shown in the swap's
 * output (`sato_hub_gate`) and is never a refusal. `unknown`, or an answer with no gate at all, is "the check could not say": it
 * refuses only when the owner chose that (`on_check_unavailable`; never chosen = refuse, as everywhere), and proceeds when the owner
 * chose "allow". With the gate off nothing is refused. A swap's gate is part of its quote, so `--skip-check` cannot skip it.
 */
export function swapGateRefusals(policy, gate) {
  const gateOn = policy?.check_gate === "no" || policy?.check_gate === "caution";
  if (!gateOn) return [];
  const view = gateView(gate);
  if (!view || !["go", "caution", "no"].includes(view.verdict)) {
    return gateRefusals(policy, { unavailable: true, verdict: null, reason: view?.verdict === "unknown" ? "Sato Hub's gate on this swap answered unknown" : "Sato Hub's swap answer carries no gate verdict" });
  }
  if (view.verdict !== "no") return [];
  const where = gateTargetsText(view);
  return [
    {
      rule: "check_no",
      limit: policy.check_gate,
      observed: `no${where ? ` (${where})` : ""}`,
      message: `Sato Hub's gate on this swap came back "no"${where ? ` (${where})` : ""}, and the owner set checks to stop on that. Nothing was signed. The gate describes the swap's venue and tokens, not the owner.`,
    },
  ];
}

// ---------------------------------------------------------------- token resolver

/** True for something that is a link (the kit never parses one itself: only Sato Hub's resolver turns a link into a token). */
export const looksLikeLink = (input) => /^\s*(https?:\/\/|[a-z0-9-]+(\.[a-z0-9-]+)+\/)/i.test(String(input ?? ""));

/**
 * Ask Sato Hub what is at an address, a mint or a link (`onchain_agent_resolve_token`). Never throws.
 * Returns { ok: true, token, signature: { ok } | { ok: false, error } } or { ok: false, reason, error? }:
 *   reason "unavailable"   the tool is missing (an older Sato Hub), errored, timed out or sent something unusable
 *   reason "not_resolved"  Sato Hub answered, but could not say what the input is (`error` is its own sentence, `code` its code)
 *
 * The answer is a HINT, not the truth: the caller re-reads decimals and the token program from the chain, and the chain wins.
 * Its price and liquidity are one pool's listing, dated by `sources`; they are shown as such and never used to size a trade.
 */
export async function resolveTokenViaHub(input, { chain, call = callTool, verifySignature, maxAgeMs = 10 * 60 * 1000 } = {}) {
  const args = { input: String(input), ...(chain ? { chain } : {}), response_format: "json" };
  let r;
  try {
    r = await call("onchain_agent_resolve_token", args);
  } catch (err) {
    return { ok: false, reason: "unavailable", error: err.message };
  }
  const s = r?.structured;
  if (r?.isError || !s || typeof s !== "object") return { ok: false, reason: "unavailable", error: String(r?.text ?? "no answer").slice(0, 300) };
  if (s.resolved === false) return { ok: false, reason: "not_resolved", code: s.code ?? null, error: String(s.error ?? "Sato Hub could not resolve this").slice(0, 300) };
  const chainName = String(s.chain ?? "").toLowerCase();
  if (typeof s.address !== "string" || !s.address || !isKnownChain(chainName)) return { ok: false, reason: "unavailable", error: "the answer names no token" };
  let signature = { ok: false, error: "not checked" };
  try {
    const v = verifySignature ?? (await import("./hub-signature.js")).verifyHubSignature;
    await v(s, { maxAgeMs });
    signature = { ok: true };
  } catch (err) {
    signature = { ok: false, error: err.message };
  }
  return { ok: true, token: { ...s, chain: chainName }, signature };
}
