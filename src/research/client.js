// `research`: the one place that asks Sato Hub. It can call the tools in RESEARCH_TOOLS and no other, with arguments src/research/topics.js
// builds field by field. It has its own small caller because src/satohub.js reads this agent's files (the last swap's note), and nothing
// in this folder may: test/research-imports.test.js walks what it imports.

import { answerAsWritten, clean } from "../text.js";
import { hubHeaders } from "../version.js";

/** Every tool `research` can call. All of them only read; none saves, registers, quotes a trade or makes a receipt. */
export const RESEARCH_TOOLS = Object.freeze({
  market: "onchain_agent_get_metrics",
  token: "onchain_agent_resolve_token",
  economy: "onchain_agent_get_agent_economy",
  trend: "onchain_agent_get_trend",
  chain: "onchain_agent_get_chain_card",
  contracts: "onchain_agent_get_contract_facts",
  number: "onchain_agent_explain_number",
});

const DEFAULT_ENDPOINT = "https://satohub.ai/api/mcp";
export const DEFAULT_HOST = new URL(DEFAULT_ENDPOINT).hostname;
export const TIMEOUT_MS = 30_000; // as the kit's other calls to Sato Hub; it covers the whole answer, not only its first byte
export const MAX_ANSWER_BYTES = 1024 * 1024; // the largest real answer (every chain and stage of one venue) is far below this

/** A run that ends without an answer. `exit`: 1 no answer, 2 the request has to change, 3 the answer was refused. */
export class ResearchStop extends Error {
  constructor(exit, reason, message, extra = {}) {
    super(message);
    this.name = "ResearchStop";
    this.exit = exit;
    this.reason = reason;
    this.extra = extra;
  }
}
const stop = (exit, reason, message, extra) => new ResearchStop(exit, reason, message, extra);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const said = (v, max = 600) => {
  const s = typeof v === "string" ? clean(v, max).replace(/^Error:\s*/, "") : "";
  return s && !/[.!?…]$/.test(s) ? `${s}.` : s;
};

/** The body as text, or null when it is larger than the cap (counted as read, after decompression). */
async function readCapped(res, maxBytes) {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) return null; // leaving the loop cancels the rest
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** One JSON-RPC message, sent as JSON or as the last `data:` line of an event stream. null when it is neither. */
function readMessage(text) {
  const events = text.split(/\r?\n/).filter((l) => l.startsWith("data:"));
  for (const candidate of [text, events.at(-1)?.slice(5)]) {
    if (candidate === undefined) continue;
    try {
      const m = JSON.parse(candidate);
      if (isObject(m)) return m;
    } catch {
      /* try the next form */
    }
  }
  return null;
}

/** Retry-After as whole seconds, when it is a plain number. */
function waitText(res) {
  const s = res.headers.get("retry-after");
  return s && /^\d{1,6}$/.test(s.trim()) ? ` Ask again in ${Number(s)} s.` : " When to ask again is not stated.";
}

/** The address to ask. One that cannot be asked is refused here, without repeating it: it may hold a name and a password. */
function endpointOf(deps) {
  let url = null;
  try {
    url = new URL(deps.endpoint ?? (process.env.SATO_AGENT_MCP_URL || DEFAULT_ENDPOINT));
  } catch {
    /* refused below */
  }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw stop(2, "usage", "SATO_AGENT_MCP_URL is not a web address this can ask (http or https, with no name or password in it). Nothing was requested.");
  return url;
}

/**
 * The Hub tools the library commands (src/hub) can call, and the arguments each may be sent. All of them only read. `build_plan` can save
 * a plan when it is asked to, so `save` and `public` are not on its list and cannot be sent from here.
 */
export const HUB_READS = Object.freeze(
  Object.fromEntries(
    Object.entries({
      search: ["onchain_agent_search_resources", ["query", "category", "chain", "limit", "offset"]],
      resource: ["onchain_agent_get_resource", ["slug"]],
      skills: ["onchain_agent_search_skills", ["query", "limit"]],
      preflight: ["onchain_agent_preflight", ["repo", "package", "endpoint", "agent", "token", "address", "skill", "x402", "chain"]],
      "install-steps": ["onchain_agent_get_deploy_spec", ["slug"]],
      plan: ["onchain_agent_build_plan", ["goal", "chain"]],
      agents: ["onchain_agent_search_agents", ["query", "chain"]],
      changes: ["onchain_agent_get_changes", ["since", "detail"]],
      "find-service": ["onchain_agent_find_x402_service", ["need", "chain", "max_price_usd", "limit"]],
    }).map(([read, [tool, args]]) => [read, Object.freeze({ tool, args: Object.freeze(args) })]),
  ),
);

/** One `tools/call`, sent once. The tool's `result` as it came; every other ending is a ResearchStop. */
async function post(name, args, deps, maxBytes = MAX_ANSWER_BYTES) {
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const endpoint = endpointOf(deps);
  deps.asked?.(clean(endpoint.hostname, 200));
  let res;
  let text;
  try {
    res = await (deps.fetchImpl ?? fetch)(endpoint.href, {
      method: "POST",
      redirect: "error", // a 307 or 308 would send what was typed to another address
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...hubHeaders() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = res.ok ? await readCapped(res, maxBytes) : (res.body?.cancel().catch(() => {}), "");
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") throw stop(1, "timeout", `Sato Hub did not answer within ${timeoutMs / 1000} s. It was asked once.`);
    if (/redirect/i.test(`${err?.message} ${err?.cause?.message}`)) throw stop(1, "unreachable", "Sato Hub's address answered with a redirect to another address, which is not followed, so nothing was read. It was asked once.");
    throw stop(1, "unreachable", `Sato Hub could not be reached, or its answer broke off (${clean([err?.message ?? err, err?.cause?.message].filter(Boolean).join(": "), 200)}). It was asked once.`);
  }
  if (res.status === 429) throw stop(1, "rate_limited", `Sato Hub is limiting how often it can be asked from here.${waitText(res)}`);
  if (res.status >= 500) throw stop(1, "hub_unavailable", `Sato Hub cannot answer right now (HTTP ${res.status}).`);
  if (!res.ok) throw stop(1, "http_error", `Sato Hub answered HTTP ${res.status}.`, { status: res.status });
  if (text === null) throw stop(1, "unexpected_answer", `Sato Hub's answer is larger than ${maxBytes / 1024} KB, so it was not used.`);

  const message = readMessage(text);
  if (!message) throw stop(1, "unexpected_answer", "Sato Hub's answer could not be read.");
  if (message.error) throw stop(1, "hub_error", `Sato Hub returned an error. ${said(message.error?.message) || "It gave no reason."}`);
  return message.result;
}

/** The structured answer of a tool's result, or a ResearchStop. `none` starts the sentence for a tool that says it failed. */
function structured(result, none) {
  const body = isObject(result?.structuredContent) ? result.structuredContent : null;
  answerAsWritten(body); // a command named in it is its writer's, and is shown as written

  // The fact tools ask back, or name an error, inside the structured answer.
  if (body?.needs_input === true) {
    const names = (Array.isArray(body.candidates) ? body.candidates : [])
      .map((c) => (typeof c === "string" ? c : (c?.name ?? c?.chain ?? c?.key ?? c?.value ?? null)))
      .filter((c) => typeof c === "string")
      .slice(0, 12)
      .map((c) => clean(c, 60));
    const words = [said(body.note), said(body.fix)].filter(Boolean).join(" ");
    throw stop(2, "input_needed", `Sato Hub could not answer this as asked. ${words ? `Sato Hub says: ${words}` : "It gave no reason."}${names.length ? ` It suggests: ${names.join(", ")}.` : ""}`);
  }
  if (isObject(body?.error)) {
    const e = body.error;
    const words = `Sato Hub could not answer (${clean(e.code ?? "no code", 60)}). ${said(e.fix) || said(e.message) || "It gave no reason."}`;
    throw e.retryable === true ? stop(1, "hub_unavailable", words) : stop(1, "not_answered", words);
  }
  if (result?.isError) {
    // A wrong name and a fault on Sato Hub's side come back in the same form, so the kit does not guess which one it was.
    const words = said((Array.isArray(result.content) ? result.content : []).find((c) => typeof c?.text === "string")?.text, 900);
    throw stop(1, "not_answered", words ? `${none}. Sato Hub says: ${words}` : `${none} and no reason.`, { body });
  }
  if (!body) throw stop(1, "unexpected_answer", "Sato Hub's answer has a form this version of the kit does not know, so nothing from it is shown.");
  return body;
}

/**
 * Ask one research tool once. Returns its structured answer (a plain object); every other ending is a ResearchStop with a plain sentence.
 * `topic` is a key of RESEARCH_TOOLS, never a tool name. `deps.asked` is told which host the request goes to.
 */
export async function ask(topic, args, deps = {}) {
  if (!Object.hasOwn(RESEARCH_TOOLS, topic)) throw new TypeError(`research has no tool for "${topic}"`);
  return structured(await post(RESEARCH_TOOLS[topic], args, deps), "Sato Hub gave no figures");
}

/** A library answer can be longer than a figure: a change feed covers many days. */
export const MAX_LIBRARY_BYTES = 4 * 1024 * 1024;

/**
 * The same for the library commands. `read` is a key of HUB_READS, never a tool name, and only that tool's listed arguments are sent.
 * A tool that reports a miss keeps its structured answer on the stop (`extra.body`).
 */
export async function askHub(read, args, deps = {}) {
  if (!Object.hasOwn(HUB_READS, read)) throw new TypeError(`the library has no read called "${read}"`);
  const { tool, args: allowed } = HUB_READS[read];
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length) throw new TypeError(`"${read}" does not send ${extra.join(", ")}`);
  return structured(await post(tool, args, deps, MAX_LIBRARY_BYTES), "Sato Hub gave no answer");
}
