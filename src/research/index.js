// `sato-agent research <what>`: public figures from Sato Hub, with no wallet. Nothing in this folder reads the wallet, the keys, the limits,
// the approvals or the ledger, and nothing it imports does (test/research-imports.test.js). It writes nothing, and it works with no home
// folder. Each run asks one tool from a fixed list once (src/research/client.js).
//
// `research` never throws: it returns { exit, lines, json }, as `previewPrice` (src/price-preview.js) does. exit 0 an answer, 1 no
// answer, 2 something typed has to change, 3 the answer, or the comparison, was refused.

import { clean } from "../text.js";
import { DEFAULT_HOST, RESEARCH_TOOLS, ResearchStop } from "./client.js";
import { compare } from "./compare.js";
import { figureLines } from "./figures.js";
import { chain, chainKey, contracts, economy, finding, market, plain, token, trend } from "./topics.js";
import { isAddress, keyMaterial, keyMaterialText, noWordOver, tokenInput } from "./typed.js";

const KINDS = ["chain", "usdc", "cctp_domain", "deployment", "x402_default_asset"];
export const MAX_POINTS = 30; // Sato Hub sends no more
export const GRAINS = ["weekly", "daily"];
export { KINDS as CONTRACT_KINDS }; // src/mcp/tools.js offers the same values

/** Something typed is missing or wrong. Nothing has been requested. */
class AskError extends Error {}

/**
 * Before anything else is read: no word and no flag, known or not, may hold key material (src/research/typed.js). Several words are also
 * looked at together, for a phrase that was typed without quotes.
 */
function refuseKeyMaterial(words, flags) {
  const refuse = (name, value, options) => {
    const why = keyMaterial(value, options);
    if (why) throw new AskError(keyMaterialText(name, why));
  };
  words.forEach((w, i) => refuse("what was typed after research", w, { slug: i === 1 && words[0] === "number" }));
  if (words.length > 2) refuse("what was typed after research", words.join(" "));
  for (const [f, value] of Object.entries(flags)) for (const v of [value].flat()) if (typeof v === "string") refuse(`--${f}`, v);
}

function text(value, name, { max, pattern = null, hint = "", test = null }) {
  const s = String(value ?? "").trim();
  if (!s) throw new AskError(`${name} is missing${hint ? ` (${hint})` : ""}`);
  // What was typed is not repeated: it could be something that should not be on a screen.
  if (s.length > max || s !== clean(s, max) || (pattern && !pattern.test(s)) || (test && !test(s))) throw new AskError(`${name} is not valid${hint ? ` (${hint})` : ""}. Nothing was requested`);
  return s;
}
const optional = (value, name, rule) => (value === undefined ? undefined : text(value, name, rule));
/** A name the kit compares with the ones in the answer needs at least one letter or digit: "-" would match every other name without one. */
const NAME = { max: 40, pattern: /^[\p{L}\p{N} ._:()-]+$/u, test: (s) => plain(s) !== "" };
/** A stage can be one long word ("gateway_reported_burn_intent_expiration_height"), but a long one has no capitals. */
const STAGE = { ...NAME, max: 60, test: (s) => NAME.test(s) && (noWordOver(s, 42) || s === s.toLowerCase()) };
/** A contract's address or its name. No name in the sources Sato Hub reads is one word of more than 42 characters. */
const CONTRACT = { max: 80, pattern: /^[0-9a-zA-Z._-]+$/, test: (s) => isAddress(s) || noWordOver(s, 42) };
/** The same for a chain that picks rows out of an answer. Sato Hub writes those in Latin letters, so another alphabet could match none. */
const chainName = (s) => anyChain(s) && !/[^\x20-\x7e]/.test(s);
/** The part of a CAIP-2 id after the ":" has at most 32 characters, and no chain's name is one longer word. */
const anyChain = (s) => plain(s) !== "" && noWordOver(s, 32);
const CHAIN = { ...NAME, test: chainName, hint: "a chain's name in Latin letters, or its id" };
/** A chain Sato Hub looks up itself, in any alphabet. */
const ANY_CHAIN = { ...NAME, max: 60, test: anyChain, hint: "a name, a chain id or a CAIP-2 id" };

/** One topic: what follows it, the flags it takes, how they are read, and what runs. */
const TOPICS = Object.freeze({
  market: { usage: "research market", flags: [], read: () => ({}), run: market },
  token: {
    usage: "research token <address|mint|link> [--chain <chain>]", takes: "a token", flags: ["chain"],
    read: (w, f) => ({ input: text(w, "the token", { max: 600, pattern: /^\S+$/, test: (s) => tokenInput(s) !== null, hint: "a 0x address or a mint, with or without its chain in front, or a link" }), chain: optional(f.chain, "--chain", CHAIN) }), run: token,
  },
  economy: {
    usage: "research economy [--venue <venue>] [--chain <chain>] [--stage <stage>]", flags: ["venue", "chain", "stage"],
    read: (_w, f) => {
      if (f.stage !== undefined && f.venue === undefined && f.chain === undefined) throw new AskError("--stage needs --venue or --chain with it");
      return { venue: optional(f.venue, "--venue", NAME), chain: optional(f.chain, "--chain", CHAIN), stage: optional(f.stage, "--stage", STAGE) };
    },
    run: economy,
  },
  trend: {
    usage: `research trend --venue <venue> --stage <stage> [--chain <chain>] [--grain weekly|daily] [--points <1-${MAX_POINTS}>]`, flags: ["venue", "stage", "chain", "grain", "points"],
    read: (_w, f) => {
      if (f.grain !== undefined && !GRAINS.includes(f.grain)) throw new AskError(`--grain must be ${GRAINS.join(" or ")}`);
      const points = f.points === undefined ? undefined : /^\d{1,2}$/.test(f.points) ? Number(f.points) : 0;
      if (points !== undefined && (points < 1 || points > MAX_POINTS)) throw new AskError(`--points must be a whole number from 1 to ${MAX_POINTS}`);
      return { venue: text(f.venue, "--venue", NAME), stage: text(f.stage, "--stage", STAGE), chain: optional(f.chain, "--chain", CHAIN), grain: f.grain, points };
    },
    run: trend,
  },
  chain: { usage: "research chain <chain>", takes: "a chain", flags: [], read: (w) => ({ chain: text(w, "the chain", ANY_CHAIN) }), run: chain },
  contracts: {
    usage: `research contracts <chain> [--kind ${KINDS.join("|")}] [--protocol <name>] [--contract <address>]`, takes: "a chain", flags: ["kind", "protocol", "contract"],
    read: (w, f) => {
      if (f.kind !== undefined && !KINDS.includes(f.kind)) throw new AskError(`--kind must be one of: ${KINDS.join(", ")}`);
      return { chain: text(w, "the chain", ANY_CHAIN), kind: f.kind, protocol: optional(f.protocol, "--protocol", NAME), contract: optional(f.contract, "--contract", CONTRACT) };
    },
    run: contracts,
  },
  number: { usage: "research number <slug>", takes: "a slug", flags: [], read: (w) => ({ slug: text(w, "the slug", { max: 120, pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/, hint: "the last part of a satohub.ai/numbers/ address" }) }), run: finding },
  compare: {
    usage: "research compare --venue <venue> --stage <stage> --chains <chain,chain>", flags: ["venue", "stage", "chains"],
    read: (_w, f) => {
      const chains = text(f.chains, "--chains", { max: 90, pattern: /^[\p{L}\p{N} ._:(),-]+$/u, hint: "two chains, with a comma between them" }).split(",").map((c) => c.trim()).filter(Boolean);
      if (!chains.every(chainName)) throw new AskError(`--chains is not valid (two chains, each by ${CHAIN.hint}). Nothing was requested`);
      if (chains.length !== 2 || chainKey(chains[0]) === chainKey(chains[1])) throw new AskError("--chains takes two different chains, with a comma between them");
      return { venue: text(f.venue, "--venue", NAME), stage: text(f.stage, "--stage", STAGE), chains };
    },
    run: compare,
  },
});

export const RESEARCH_TOPICS = Object.freeze(Object.keys(TOPICS));
/** Flags that only `research` takes (bin/sato-agent.js refuses them anywhere else). */
export const RESEARCH_FLAGS = Object.freeze(["venue", "stage", "grain", "points", "protocol", "contract"]);

export const RESEARCH_HELP = `${RESEARCH_TOPICS.map((t) => TOPICS[t].usage).join("\n  ")}
                                         public figures from Sato Hub. Needs no wallet: it reads no wallet, settings or limits, and writes
                                         nothing. Each figure has its value, unit, what it measures, source, date, when it was read and what
                                         is missing (gaps); an unknown value is "unknown", never 0. market: agent-token listings and the
                                         ERC-8004 count. token: one token's market listing. economy: agent venues by chain and stage. trend:
                                         one series over time. chain and contracts: dated facts and addresses. number: one published
                                         figure. compare: one stage on two chains; refused (exit 3) when a reading is missing, stale or not
                                         like for like. No answer: exit 1. Public wallet records are not available yet`;
const USAGE = `research <${RESEARCH_TOPICS.join("|")}>`;
/** Said before anything is requested: Sato Hub has nothing to answer this with. */
const NO_WALLET_RECORDS = "Public wallet records are not available yet: Sato Hub has no such read. Nothing was requested.";

const NOTHING = "Nothing was signed or sent.";

/** Said with every answer, and every "no answer", from an address that is not Sato Hub's own. Only the host: the rest may hold a secret. */
const otherHostNote = (host) => `SATO_AGENT_MCP_URL is set: this run asked ${host}, not ${DEFAULT_HOST}.`;

function ending(topic, exit, reason, message, extra = {}, notes = []) {
  const lines = [...(exit === 2 ? [`usage: ${message}`] : exit === 3 ? [`REFUSED ${reason}: ${message}`, NOTHING] : [`No answer: ${message}`, NOTHING]), ...notes.map((n) => `Note: ${n}`)];
  return {
    exit,
    lines,
    json: {
      research: topic, status: exit === 3 ? "refused" : "no_answer", reason, message, figures: [], comparison: null, gaps: [], rules: [], notes, served_as: null, read_at: null, answer_built_at: null, hub: null, signed: false, sent: false,
      ...(exit === 3 ? { refused: extra.refused ?? [{ rule: reason, limit: null, observed: null, message }] } : {}),
    },
  };
}

function success(topic, a) {
  const served = a.served_as;
  const c = a.comparison ?? null;
  const lines = [
    `Sato Hub research: ${topic}. Read ${a.read_at}.`,
    ...(served ? [`Sato Hub read the request as: ${served.served}${served.note ? ` (${served.note})` : ""}`] : []),
    ...a.figures.flatMap(figureLines),
    ...(a.figures.length ? [] : ["No figures."]),
    ...(c ? [`Difference (${c.is}, ${c.as_of}): ${c.difference} ${c.unit}. ${c.note}`] : []),
    ...a.notes.map((n) => `Note: ${n}`),
    ...a.gaps.map((g) => `Gap in the whole answer (${g.field}): ${g.reason}`),
    ...(a.rules.length ? ["Sato Hub's rules for its figures:", ...a.rules.map((r) => `  - ${r}`)] : []),
  ];
  return {
    exit: 0,
    lines,
    json: {
      research: topic, status: "ok", reason: null, message: null, figures: a.figures, comparison: c, gaps: a.gaps, rules: a.rules, notes: a.notes, served_as: served, read_at: a.read_at, answer_built_at: a.answer_built_at,
      hub: { tool: RESEARCH_TOOLS[topic === "compare" ? "economy" : topic], signature: a.signature }, signed: false, sent: false,
    },
  };
}

/** `words`: what follows `research`. `flags`: every flag that was typed. `deps`: { fetchImpl, now, timeoutMs, endpoint, jwks, pinned } for tests. */
export async function research({ words = [], flags = {} } = {}, deps = {}) {
  const [name, ...rest] = words;
  const topic = typeof name === "string" && Object.hasOwn(TOPICS, name) ? name : null;
  let notes = []; // set when a request goes to another host than Sato Hub's
  const asked = (host) => (notes = host === DEFAULT_HOST ? [] : [otherHostNote(host)]);
  try {
    refuseKeyMaterial(words, flags);
    if (name === "wallet" || name === "wallets") throw new AskError(NO_WALLET_RECORDS);
    if (!topic) throw new AskError(name === undefined ? USAGE : `that is not a research topic. ${USAGE}`);
    const t = TOPICS[topic];
    // --dry-run changes nothing here, as for every command that only reads (`dry: "same"` in src/commands.js).
    // --practice chooses the folder (bin/sato-agent.js) and changes nothing about what is read, so every topic takes it.
    const extra = Object.keys(flags).filter((f) => f !== "json" && f !== "dry-run" && f !== "practice" && flags[f] !== undefined && !t.flags.includes(f));
    if (extra.length) throw new AskError(`research ${topic} does not take ${extra.map((f) => `--${f}`).join(", ")}. ${t.usage}`);
    if (rest.length > (t.takes ? 1 : 0)) throw new AskError(t.takes ? `research ${topic} takes ${t.takes}, as one word or in quotes. ${t.usage}` : `research ${topic} takes no words after it. ${t.usage}`);
    if (t.takes && !rest.length) throw new AskError(t.usage);
    const opts = t.read(rest[0], flags);
    const clock = deps.now ?? Date.now;
    const a = await t.run(opts, { ...deps, asked, now: () => new Date(clock()).toISOString() });
    return success(topic, { ...a, notes: [...notes, ...a.notes] });
  } catch (err) {
    if (err instanceof AskError) return ending(topic, 2, "usage", err.message);
    if (err instanceof ResearchStop) return ending(topic, err.exit, err.reason, err.message, err.extra, notes);
    return ending(topic, 1, "error", `something went wrong here (${clean(err?.message ?? err, 300)}).`, {}, notes);
  }
}
