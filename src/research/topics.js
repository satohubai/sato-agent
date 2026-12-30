// `research <what>`: what each topic asks Sato Hub, and how its answer becomes figures (src/research/figures.js). One function per topic.
// Each builds its own arguments field by field, checks that the answer is about what was asked, and reads only fields it knows.

import { evmChainKeys, getChain } from "../chains.js";
import { clean } from "../text.js";
import { HubSignatureError, verifyHubSignature } from "../hub-signature.js";
import { ResearchStop, ask } from "./client.js";
import { PAST_POINT, clockProblem, coverageGaps, dateOf, dayOf, figure, freshness, isObject, list, number, rulesOf, servedAs, withoutFreshness, words } from "./figures.js";
import { tokenInput } from "./typed.js";

/** Figures in one answer, on screen and in the document. What is left out is said. */
export const MAX_FIGURES = 60;
const WEEK = 7;
const TOKENS_SHOWN = 10;
const FACTS_SHOWN = 25;

const unexpected = (what) => new ResearchStop(1, "unexpected_answer", `Sato Hub's answer has a form this version of the kit does not know (${what}), so nothing from it is shown.`);
const notCovered = (message) => new ResearchStop(1, "not_covered", message);
const mismatch = (message) => new ResearchStop(3, "response_mismatch", `Sato Hub's answer is not about what was asked, so it is not shown: ${message}`);

/** A name without case, spaces and punctuation. Letters of every alphabet stay, so two different names never become one. "" for "-". */
export const plain = (v) => (typeof v === "string" ? v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") : "");
/** The chains the kit can tell apart: its own from the registry, then two more that Sato Hub's rows name. key: { label, ids }. */
const KNOWN_CHAINS = Object.freeze(Object.fromEntries([
  ...[...evmChainKeys(), "solana"].map(getChain),
  ...[["Ethereum", 1], ["Optimism", 10]].map(([label, chainId]) => ({ label, chainId, caip2: `eip155:${chainId}` })),
].map((c) => [plain(c.label), { label: c.label, ids: [c.caip2, String(c.chainId ?? "")].filter(Boolean) }])));
const CHAIN_ALIASES = Object.freeze({
  ...Object.fromEntries(Object.entries(KNOWN_CHAINS).flatMap(([key, { ids }]) => ids.map((id) => [plain(id), key]))),
  bnb: "bnbchain", bsc: "bnbchain", basemainnet: "base", arb: "arbitrum", arbitrumone: "arbitrum", matic: "polygon", pol: "polygon", sol: "solana", solanamainnet: "solana",
  eth: "ethereum", ethereummainnet: "ethereum", op: "optimism", opmainnet: "optimism",
});
export function chainKey(v) {
  const k = plain(v);
  return Object.hasOwn(CHAIN_ALIASES, k) ? CHAIN_ALIASES[k] : k;
}
const isKnown = (v) => Object.hasOwn(KNOWN_CHAINS, chainKey(v));
/** A chain as a CAIP-2 id in lower case: one the kit knows, a CAIP-2 id, or a number (an EVM chain id). null for any other name. */
function chainId(v) {
  if (isKnown(v)) return KNOWN_CHAINS[chainKey(v)].ids[0].toLowerCase();
  const evm = /^(?:eip155:)?0*(\d+)$/i.exec(v);
  if (evm) return `eip155:${evm[1]}`;
  return /^[a-z0-9-]{3,8}:\S+$/i.test(v) ? v.toLowerCase() : null;
}
/** Is `answered` another chain than `asked`? Only when both can be read as ids: a name the kit does not know is Sato Hub's to resolve. */
const isOtherChain = (asked, answered) => chainId(asked) !== null && chainId(answered) !== null && chainId(asked) !== chainId(answered);
const names = (values, max = 20) => {
  const all = [...new Set(values.map((v) => words(v, 60)).filter(Boolean))];
  return all.length ? `${all.slice(0, max).join(", ")}${all.length > max ? ` and ${all.length - max} more` : ""}` : "none";
};

/** The parts every answer has. `keptMinutes`: how long Sato Hub may serve this answer again after it was built. */
function answer(body, readAt, all, { notes = [], gaps = [], coverage = true, keptMinutes = 0 } = {}) {
  const clock = clockProblem(body, readAt, keptMinutes);
  const figures = clock ? all.map(withoutFreshness) : all;
  // An answer that does not say when it was built is only worth a word when a figure would have been called current or late.
  const doubted = clock && (clock.rule === "clock_differs" || figures.some((f, i) => f !== all[i]));
  const cut = figures.length - MAX_FIGURES;
  return {
    figures: figures.slice(0, MAX_FIGURES),
    gaps: [...(doubted ? [{ field: "freshness", reason: `unknown for every figure: ${clock.message}` }] : []), ...gaps, ...(cut > 0 ? [{ field: "figures", reason: `${cut} more figures are in Sato Hub's answer and not shown. Ask for less at once (--venue, --chain, --stage, --kind or --protocol)` }] : []), ...(coverage ? coverageGaps(body) : [])],
    rules: rulesOf(body),
    notes: notes.map((n) => words(n, 900)).filter(Boolean),
    served_as: servedAs(body),
    answer_built_at: dateOf(body.meta?.generated_at),
    signature: "not_sent",
    read_at: readAt,
  };
}

// ---- market ---------------------------------------------------------------------------------------------------------------------

export async function market(_opts, ctx) {
  const body = await ask("market", { token_limit: TOKENS_SHOWN, response_format: "json" }, ctx);
  const readAt = ctx.now();
  const erc = body.erc8004;
  if (!isObject(erc) || !Array.isArray(body.top_agent_tokens)) throw unexpected("no registry count or no token list");
  const registry = words(erc.identity_registry, 60);
  const figures = [
    figure({
      what: "agent ids in the ERC-8004 Identity Registry", chain: erc.network, stage: "registered", value: erc.registered_agents, readAt, asOf: erc.checked_at,
      source: registry ? `the registry contract ${registry}` : null,
      note: [erc.live === true ? null : "Sato Hub does not mark this as a live read of the chain.", erc.other_chains?.note].filter((s) => typeof s === "string").join(" "),
    }),
  ];
  for (const t of body.top_agent_tokens.slice(0, TOKENS_SHOWN)) {
    if (!isObject(t)) continue;
    const named = { symbol: words(t.symbol, 40) ?? "not stated", name: words(t.name, 80) ?? "not stated" };
    const token = { id: t.resource_slug, readAt, thirdParty: named };
    figures.push(
      figure({ ...token, what: "market price of one token", value: t.current_price }),
      figure({ ...token, what: "market capitalisation", value: t.market_cap }),
      figure({ ...token, what: "change of the market price over 24 hours", value: t.price_change_percentage_24h, unit: "percent", windowDays: 1 }),
    );
  }
  return answer(body, readAt, figures, { notes: ["The tokens are those of projects in Sato Hub's directory. The list is not the whole market, and it is not a recommendation."] });
}

// ---- token ----------------------------------------------------------------------------------------------------------------------

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE_WORDS = { missing_signature: "it carries no signature", stale: "it was signed too long ago", future: "its date is ahead of this computer's clock", unknown_kid: "it was signed with a key this version of the kit does not know", key_revoked: "Sato Hub has revoked the key that signed it", bad_signature: "its signature does not check out" };

export async function token({ input, chain }, ctx) {
  const body = await ask("token", { input, ...(chain ? { chain } : {}) }, ctx);
  try {
    await verifyHubSignature(body, { fetchImpl: ctx.fetchImpl ?? fetch, now: Date.parse(ctx.now()), ...(ctx.jwks ? { jwks: ctx.jwks } : {}), ...(ctx.pinned ? { pinned: ctx.pinned } : {}) });
  } catch (err) {
    if (!(err instanceof HubSignatureError)) throw err;
    throw new ResearchStop(3, "signature_unverified", `Sato Hub signs this answer, and this one could not be shown to come from Sato Hub, so it is not shown: ${SIGNATURE_WORDS[err.code] ?? clean(err.code, 60)}.`);
  }
  const readAt = ctx.now();
  if (body.resolved === false && (body.code === "not_found" || body.code === "pair_unresolved")) throw notCovered(`Sato Hub could not find this token. ${words(body.error, 400) ? `Sato Hub says: ${words(body.error, 400)}` : "It gave no reason."}`);
  if (typeof body.address !== "string" || typeof body.chain !== "string" || !Array.isArray(body.sources) || !Array.isArray(body.gaps)) throw unexpected("no address, sources or gaps");
  // A link is Sato Hub's to read; an address, and a chain typed in front of it, are compared with the answer.
  const typed = tokenInput(input) ?? { address: null, chain: null };
  if (typed.address !== null && (ADDRESS.test(typed.address) ? body.address.toLowerCase() !== typed.address.toLowerCase() : body.address !== typed.address)) throw mismatch(`it is about ${clean(body.address, 80)}.`);
  if (chain && chainKey(body.chain) !== chainKey(chain)) throw mismatch(`it is about ${clean(body.chain, 40)}, not ${clean(chain, 40)}.`);
  if (typed.chain !== null && isOtherChain(typed.chain, body.chain)) throw mismatch(`it is about ${clean(body.chain, 40)}, not ${clean(typed.chain, 40)}.`);

  const from = (field) => body.sources.find((s) => isObject(s) && s.field === field) ?? {};
  const why = (field) => words(body.gaps.find((g) => isObject(g) && g.field === field)?.reason, 300);
  const row = (field, what, value, more = {}) => {
    const s = from(field);
    const reason = why(field);
    return figure({ what, id: `${body.chain}:${body.address}`, chain: body.chain, value, source: s.source, asOf: s.as_of, readAt, ...more, missing: reason ? { value: `unknown: ${reason}` } : {} });
  };
  const pool = isObject(body.main_pool) ? body.main_pool : {};
  // The date Sato Hub sends is when it read the listing. How old the listing itself was then, nobody says.
  const listed = (field) => (from(field).as_of ? [{ field: "as_of", reason: "this is when Sato Hub read the market-data listing; the listing's own time is not stated" }] : []);
  // Whoever deployed the token chose both, so they are marked as such wherever they are shown.
  const chosen = (field) => (words(body[field], 200) ? { [field]: words(body[field], 200) } : null);
  const figures = [
    row("name", "the name the token gives itself", body.name, { type: "text", thirdParty: chosen("name") }),
    row("symbol", "the symbol the token gives itself", body.symbol, { type: "text", thirdParty: chosen("symbol") }),
    row("decimals", "decimals of the token", body.decimals, { unit: "decimal places" }),
    row("program", "the kind of token contract", body.program, { type: "id" }),
    row("price_usd", "listed price, from one pool", body.price_usd, { unit: "US dollars per token", venue: pool.venue, gaps: listed("price_usd") }),
    row("liquidity_usd", "liquidity of that one pool", body.liquidity_usd, { unit: "US dollars", venue: pool.venue, gaps: listed("liquidity_usd") }),
    row("main_pool", "the pool both figures are from", pool.address, { type: "address", venue: pool.venue }),
  ];
  const assumed = body.chain_assumed ? [`No chain was given, and Sato Hub read this on ${clean(body.chain, 40)}. Add --chain to choose one.`] : [];
  return { ...answer(body, readAt, figures, { notes: [...assumed, body.caveat] }), signature: "verified" };
}

// ---- economy --------------------------------------------------------------------------------------------------------------------

const weekly = (body, asOf, readAt) => freshness({ asOf: dateOf(asOf), nextUpdate: body.meta?.next_update?.weekly, everyDays: WEEK, readAt });

/** The summary cuts a long caveat and points at an argument this kit does not take: say which command shows all of it. */
const wholeCaveat = (caveat, venue) => (typeof caveat === "string" ? caveat.replace(/\(the whole caveat: full_detail\)\s*$/, `(cut short by Sato Hub; all of it: research economy --venue ${clean(venue, 60)})`) : caveat);

/** One row of a full economy answer: one venue, chain and stage. */
export function economyFigure(body, venue, chain, s, readAt) {
  return figure({
    what: venue.name ?? venue.id, venue: venue.id, chain, stage: s.stage, windowDays: s.window_days, coveredDays: s.covered_days, value: s.value, unit: s.unit, source: body.source,
    asOf: s.as_of, readAt, fresh: weekly(body, s.as_of, readAt), method: s.method, sample: s.sample_size, publishable: s.publishable, note: wholeCaveat(s.caveat, venue.id),
    missing: venue.measurable === false && typeof venue.not_measurable_reason === "string" ? { value: `unknown: ${clean(venue.not_measurable_reason, 500)}` } : {},
    gaps: chain === null || chain === undefined ? [{ field: "chain", reason: "this row names no chain" }] : [],
  });
}
const quoteAs = (v) => (words(v.headline_safe) ? `${clean(v.id, 60)}: how Sato Hub says it may be quoted: ${clean(v.headline_safe, 400)}` : null);
const overlap = (v) => (list(v.overlaps_with).length ? `${clean(v.id, 60)} counts some of the same things as ${names(v.overlaps_with)}: never add them.` : null);

/** The full rows of an economy answer. */
export function economyRows(body) {
  if (!Array.isArray(body.venues) || body.venues.some((v) => !isObject(v) || typeof v.id !== "string" || !Array.isArray(v.chains))) throw unexpected("no list of venues with their chains");
  return body.venues.flatMap((venue) => venue.chains.flatMap((c) => list(c?.stages).filter(isObject).map((s) => ({ venue, chain: c.chain ?? null, s }))));
}

export async function economy({ venue, chain, stage }, ctx) {
  if (!venue && !chain) return economySummary(ctx);
  const body = await ask("economy", { ...(venue ? { venue } : {}), ...(chain ? { chain } : {}), response_format: "json" }, ctx);
  const readAt = ctx.now();
  let rows = economyRows(body);
  const other = body.venues.find((v) => venue && plain(v.id) !== plain(venue));
  if (other) throw mismatch(`it is about the venue ${clean(other.id, 60)}, not ${clean(venue, 60)}.`);
  if (chain) {
    const spelled = body.rule === "format-variant";
    const wrong = rows.find((r) => chainKey(r.chain) !== chainKey(chain));
    if (wrong && !(spelled && new Set(rows.map((r) => r.chain)).size === 1)) throw mismatch(`it has rows for ${wrong.chain === null ? "no named chain" : clean(wrong.chain, 60)}, not only ${clean(chain, 60)}.`);
  }
  if (!rows.length) throw notCovered(`Sato Hub has no figures for ${[venue && `the venue "${clean(venue, 60)}"`, chain && `the chain "${clean(chain, 60)}"`].filter(Boolean).join(" on ")}. \`research economy\` lists the venues it measures.`);
  if (stage) {
    const all = rows;
    rows = rows.filter((r) => plain(r.s.stage) === plain(stage));
    if (!rows.length) throw notCovered(`Sato Hub has no stage "${clean(stage, 60)}" there. It has: ${names(all.map((r) => r.s.stage), 40)}.`);
  }
  return answer(body, readAt, rows.map((r) => economyFigure(body, r.venue, r.chain, r.s, readAt)), { notes: body.venues.flatMap((v) => [quoteAs(v), overlap(v)]) });
}

/** One headline stage per venue: what Sato Hub sends when no venue or chain is named. */
async function economySummary(ctx) {
  const body = await ask("economy", { detail: "summary", response_format: "json" }, ctx);
  const readAt = ctx.now();
  if (!Array.isArray(body.venues) || body.venues.some((v) => !isObject(v) || typeof v.id !== "string" || !Array.isArray(v.readings))) throw unexpected("no list of venues with their readings");
  const figures = [];
  const gaps = [];
  for (const v of body.venues) {
    for (const part of [v, v.paired_stage].filter((p) => isObject(p) && Array.isArray(p.readings))) {
      for (const r of part.readings.filter(isObject)) {
        const s = { stage: part.stage, value: r.value, unit: r.unit ?? part.unit, sample_size: r.sample_size, publishable: r.publishable, caveat: r.caveat ?? part.caveat, as_of: part.as_of };
        figures.push(economyFigure(body, v, r.chain ?? null, s, readAt));
      }
    }
    if (number(v.more_chains) > 0) gaps.push({ field: "figures", reason: `${v.more_chains} more chains of ${clean(v.id, 60)} are not in this summary: research economy --venue ${clean(v.id, 60)}` });
  }
  if (!figures.length) throw notCovered("Sato Hub's summary has no figures in it.");
  return answer(body, readAt, figures, { gaps, notes: body.venues.flatMap((v) => [quoteAs(v), overlap(v)]) });
}

// ---- trend ----------------------------------------------------------------------------------------------------------------------

export async function trend({ venue, stage, chain, grain = "weekly", points }, ctx) {
  const body = await ask("trend", { mode: "stage", venue, stage, grain, ...(chain ? { chain } : {}), ...(points ? { points } : {}), response_format: "json" }, ctx);
  const readAt = ctx.now();
  if (body.rule === "chain-uncovered") throw notCovered(`Sato Hub has no series for "${clean(stage, 60)}" on ${clean(chain ?? "that chain", 60)}. It has one for: ${names(list(body.covered_chains).length ? body.covered_chains : list(body.series).map((s) => s?.chain))}.`);
  if (!Array.isArray(body.points) || body.points.some((p) => !isObject(p))) throw unexpected("no list of points");
  if (plain(body.venue) !== plain(venue) || plain(body.stage) !== plain(stage) || body.grain !== grain) throw mismatch(`it is about ${[body.venue, body.stage, body.grain].map((v) => clean(v ?? "not stated", 60)).join(" / ")}.`);
  if (chain && chainKey(body.chain) !== chainKey(chain) && body.rule !== "format-variant") throw mismatch(`it is about ${clean(body.chain ?? "no named chain", 60)}, not ${clean(chain, 60)}.`);
  if (!body.points.length) throw notCovered(`Sato Hub has a ${grain} series for this stage, with no points in it yet.`);
  const every = grain === "daily" ? 1 : WEEK;
  const last = body.points.length - 1;
  const figures = body.points.map((p, i) =>
    figure({
      what: `one ${grain} point of a series`, venue: body.venue, chain: body.chain, stage: body.stage, value: p.value, unit: body.unit, source: body.source, asOf: p.date, readAt,
      fresh: i === last ? freshness({ asOf: lastRead(body.as_of, p.date, grain), nextUpdate: body.meta?.next_update?.[grain], everyDays: every, readAt }) : PAST_POINT,
      method: p.method, sample: p.sample_size, missing: { value: "unknown for this period" },
    }),
  );
  return answer(body, readAt, figures, { gaps: seriesGaps(body.points, every, grain) });
}

/**
 * The day the last point of a series stands for: when Sato Hub read the series, unless its last point is older than that. A daily
 * point is the count of its whole day, so it can only be read the day after; a weekly point carries the day of its reading.
 */
function lastRead(asOf, pointDate, grain) {
  const read = dateOf(asOf);
  const point = dateOf(pointDate);
  if (read === null || point === null) return null;
  const closed = new Date(Date.parse(dayOf(point)) + (grain === "daily" ? 864e5 : 0)).toISOString().slice(0, 10);
  return closed < dayOf(read) ? closed : read;
}

/**
 * The periods a series has no point for, read from its own dates. A weekly run can be a day late or early, so what counts is how many
 * whole weeks fit between two points, not their exact days.
 */
function seriesGaps(points, every, grain) {
  const days = [...new Set(points.map((p) => dateOf(p.date)).filter(Boolean).map((d) => Date.parse(dayOf(d)) / 864e5))].sort((a, b) => a - b);
  const missed = [];
  let count = 0;
  for (let i = 1; i < days.length; i++) {
    const between = Math.round((days[i] - days[i - 1]) / every) - 1;
    count += Math.max(0, between);
    for (let k = 1; k <= between && missed.length < 12; k++) missed.push(new Date((days[i - 1] + k * every) * 864e5).toISOString().slice(0, 10));
  }
  if (!count) return [];
  const which = `${missed.join(", ")}${count > missed.length ? ` and ${count - missed.length} more` : ""}`;
  return [{ field: "figures", reason: `the series has no ${grain} point for ${every === WEEK ? `the week${count > 1 ? "s" : ""} of ` : ""}${which}: unknown, not zero` }];
}

// ---- chain and contract facts ---------------------------------------------------------------------------------------------------

const FACT_NAMES = Object.freeze({
  chain: "the chain's id in the public chain list", usdc: "USDC contract address", cctp_domain: "Circle's CCTP domain number", deployment: "contract address", x402_default_asset: "default x402 payment token address",
  rpc: "public RPC endpoints", x402_facilitators: "x402 facilitators that list this chain", activity: "chain activity",
});
const ADDRESS_KINDS = new Set(["usdc", "deployment", "x402_default_asset"]);
/** Units that are in the field's own name. Any other number inside a fact has none, and the figure says so. */
const PART_UNITS = Object.freeze({ endpoints_probed: "endpoints", count: "facilitators" });
/** Parts that are a yes or a no, for when Sato Hub sends them without a value. */
const YES_NO_PARTS = new Set(["simulate", "call_override", "debug_trace_call"]);
/** Sato Hub serves one built answer about a chain or its contracts again for this long. */
const FACTS_KEPT_MINUTES = 10;
/** Sources that disagree, on one figure. */
const CONFLICTS_SHOWN = 5;

/** Parts of a fact that are not one plain value, by name: "client (text)", "hosts (a list of 3)". */
const notShown = (parts) => parts.map(([k, v]) => `${clean(k, 60)} (${typeof v === "string" ? "text" : Array.isArray(v) ? `a list of ${v.length}` : "a group of values"})`).join(", ");

/**
 * One fact as figures: most are one; an object is one figure per part that is a number, a yes or no, or unknown (`null`), and names the
 * other parts; stated decimals are a figure of their own.
 */
function factFigures(fact, kind, chainName, readAt) {
  if (!isObject(fact)) return [];
  const disagreements = list(fact.disagreements).filter(isObject);
  const text = isObject(fact.untrusted_text) ? fact.untrusted_text : {};
  const thirdParty = Object.fromEntries([["subject", text.subject], ["chain", text.chain_name]].map(([k, v]) => [k, words(v, 120)]).filter(([, v]) => v));
  const reason = words(fact.reason, 200);
  const value = fact.value ?? null;
  const day = isObject(value) ? value.data_day : null;
  const base = {
    id: fact.id, chain: chainName, venue: fact.protocol, source: fact.source_url, asOf: day ?? fact.as_of, readAt, method: fact.method,
    fresh: freshness({ staleAfter: fact.stale_after, readAt }),
    note: [fact.scope_note, fact.attribution, words(fact.confidence_class) ? `${clean(fact.confidence_class, 40)} by its source` : null, fact.testnet === true ? "a test network" : null].filter((s) => typeof s === "string").join(". "),
    thirdParty: Object.keys(thirdParty).length ? thirdParty : null,
    conflicts: disagreements.slice(0, CONFLICTS_SHOWN).map((d) => ({ field: words(d.field, 60) ?? "a field", claims: clean(JSON.stringify(d.claims ?? null), 400) })),
    gaps: [
      ...(chainName === null ? [{ field: "chain", reason: "Sato Hub's answer does not state which chain it is about" }] : []),
      ...(disagreements.length > CONFLICTS_SHOWN ? [{ field: "conflicts", reason: `${disagreements.length - CONFLICTS_SHOWN} more disagreements between sources are not shown here` }] : []),
    ],
    missing: { ...(reason ? { value: `unknown: ${reason}` } : {}), ...(words(fact.reasons?.as_of) ? { as_of: clean(fact.reasons.as_of, 200) } : {}) },
  };
  const what = FACT_NAMES[kind] ?? "a fact";
  const hiddenGap = (parts) => (parts.length ? [{ field: "figures", reason: `other parts of this fact are not shown here: ${notShown(parts)}` }] : []);
  if (kind === "activity") {
    const metric = words(String(fact.id ?? "").split(":").at(-1), 80);
    const amount = isObject(value) ? value : {};
    const others = Object.entries(amount).filter(([k]) => !["amount", "unit", "data_day"].includes(k));
    return [figure({ ...base, what: metric ? `${what}: ${metric}` : what, value: amount.amount, unit: amount.unit, gaps: [...base.gaps, ...hiddenGap(others)] })];
  }
  if (!isObject(value)) return [figure({ ...base, what, value, type: ADDRESS_KINDS.has(kind) ? "address" : value === null && (kind === "rpc" || kind === "x402_facilitators") ? "text" : "id" }), ...decimals(fact, base)];
  const unread = list(value.not_read);
  // `data_day` is the date of the figures, and `not_read` is a gap of its own.
  const parts = Object.entries(value).filter(([k, v]) => k !== "data_day" && !(k === "not_read" && Array.isArray(v)));
  const plainPart = ([, v]) => v === null || typeof v === "number" || typeof v === "boolean";
  const others = parts.filter((p) => !plainPart(p));
  const gaps = [...base.gaps, ...(unread.length ? [{ field: "value", reason: `not read this time: ${names(unread, 30)}` }] : [])];
  if (others.length === parts.length) return [figure({ ...base, what, value: null, type: "text", gaps, missing: { ...base.missing, value: others.length ? `unknown here: Sato Hub sent no part that is one plain value; not shown here: ${notShown(others)}` : (base.missing.value ?? "unknown: Sato Hub sent an empty value") } }), ...decimals(fact, base)];
  return [
    ...parts.filter(plainPart).map(([k, v]) => {
      const yesNo = typeof v === "boolean" || (v === null && YES_NO_PARTS.has(k));
      const why = v === null && !base.missing.value ? { value: "unknown: Sato Hub sent this part with no value" } : {};
      return figure({ ...base, what: `${what}: ${clean(k, 60)}`, value: v, type: yesNo ? "yes_no" : "number", unit: Object.hasOwn(PART_UNITS, k) ? PART_UNITS[k] : null, gaps: [...gaps, ...hiddenGap(others)], missing: { ...base.missing, ...why } });
    }),
    ...decimals(fact, base),
  ];
}
const decimals = (fact, base) => (number(fact.decimals) === null ? [] : [figure({ ...base, what: "decimals of that token", value: fact.decimals, unit: "decimal places" })]);

const SECTIONS = [["registry", "chain"], ["usdc", "usdc"], ["cctp_domain", "cctp_domain"], ["erc8004", "deployment"], ["rpc", "rpc"], ["x402_facilitators", "x402_facilitators"], ["x402_default_asset", "x402_default_asset"], ["activity", "activity"]];

export async function chain({ chain: asked }, ctx) {
  const body = await ask("chain", { chain: asked, response_format: "detailed" }, ctx);
  const readAt = ctx.now();
  if (!isObject(body.sections)) throw unexpected("no sections");
  const chainName = words(body.chain?.key, 60) ?? words(body.id, 80);
  // Sato Hub resolves names and ids itself; an answer about another chain than one the kit can name is still told apart here.
  const known = [body.id, body.chain?.key, body.chain?.caip2, String(body.chain?.chain_id ?? ""), body.sections.registry?.untrusted_text?.chain_name].map(chainKey).filter(Boolean);
  if (!known.includes(chainKey(asked)) && !servedAs(body)) throw mismatch(`it is about ${chainName ?? "a chain it does not name"}, not ${clean(asked, 60)}.`);
  const figures = SECTIONS.flatMap(([section, kind]) => {
    const facts = Array.isArray(body.sections[section]) ? body.sections[section] : [body.sections[section]];
    return facts.flatMap((f) => factFigures(f, kind, chainName, readAt));
  });
  const facts = (s) => [body.sections[s] ?? []].flat();
  const absent = SECTIONS.map(([s]) => s).filter((s) => !facts(s).length);
  const unread = SECTIONS.map(([s]) => s).filter((s) => facts(s).some((f) => !isObject(f)));
  const other = Object.keys(body.sections).filter((s) => !SECTIONS.some(([known]) => known === s));
  const gaps = [
    absent.length ? `Sato Hub's answer has nothing on: ${absent.join(", ")}` : null,
    unread.length ? `something in a form this version of the kit does not know was sent for: ${unread.join(", ")}` : null,
    other.length ? `Sato Hub's answer has parts this version of the kit does not show: ${names(other)}` : null,
  ].filter(Boolean).map((reason) => ({ field: "figures", reason }));
  if (!figures.length) throw notCovered(`Sato Hub has no facts about ${clean(asked, 60)}.`);
  return answer(body, readAt, figures, { notes: list(body.not_covered), gaps, keptMinutes: FACTS_KEPT_MINUTES });
}

/** Is `address` the one this fact is about: its value, another way its source writes it, or a claim of one of the sources that disagree? */
const mentions = (fact, address) => JSON.stringify([fact?.value, fact?.untrusted_text?.variants, list(fact?.disagreements).map((d) => d?.claims)]).toLowerCase().includes(address.toLowerCase());

export async function contracts({ chain: asked, kind, protocol, contract }, ctx) {
  const body = await ask("contracts", { chain: asked, ...(kind ? { kind } : {}), ...(protocol ? { protocol } : {}), ...(contract ? { contract } : {}), limit: FACTS_SHOWN, response_format: "detailed" }, ctx);
  const readAt = ctx.now();
  // No facts at all is `facts: null` with a reason: "there is none" and "it could not be read" are two different answers.
  if (body.facts === null && typeof body.reason === "string") {
    if (body.reason === "read_failed") throw new ResearchStop(1, "hub_unavailable", "Sato Hub could not read its records of contract facts just now, so whether it has one for this is unknown.");
    if (body.reason === "not_yet_archived") throw notCovered("Sato Hub has not read the sources for these facts yet.");
    throw notCovered(`Sato Hub has no contract fact for this${typeof body.fix === "string" ? `. Sato Hub says: ${words(body.fix, 400)}` : "."}`);
  }
  if (!Array.isArray(body.facts)) throw unexpected("no list of facts");
  const wrong = body.facts.find((f) => (kind && f?.kind !== kind) || (protocol && plain(f?.protocol) !== plain(protocol)));
  if (wrong && !servedAs(body)) throw mismatch(`it has a fact of kind ${clean(wrong?.kind ?? "not stated", 60)}${wrong?.protocol ? ` for ${clean(wrong.protocol, 60)}` : ""}.`);
  // The chain a figure is labelled with is the one Sato Hub says it answered about, never the one that was typed.
  const about = words(body.query?.chain, 80);
  if (about !== null && isOtherChain(asked, about)) throw mismatch(`it is about ${clean(about, 60)}, not ${clean(asked, 60)}.`);
  const chainName = about !== null && isKnown(about) ? KNOWN_CHAINS[chainKey(about)].label : about;
  if (contract && ADDRESS.test(contract) && body.facts.some((f) => !mentions(f, contract))) throw mismatch("it has a fact about another address than the one asked for.");
  if (!body.facts.length) throw notCovered(`Sato Hub has no contract facts for this. ${list(body.not_covered).map((n) => words(n)).filter(Boolean).join(" ")}`.trim());
  const more = number(body.total) !== null && body.total > body.facts.length ? [{ field: "figures", reason: `${body.total - body.facts.length} more facts match and were not sent. Add --kind, --protocol or --contract` }] : [];
  const odd = body.facts.filter((f) => !isObject(f)).length;
  if (odd) more.push({ field: "figures", reason: `${odd} of the facts came in a form this version of the kit does not know` });
  return answer(body, readAt, body.facts.flatMap((f) => factFigures(f, typeof f?.kind === "string" ? f.kind : "", chainName, readAt)), { gaps: more, notes: list(body.not_covered), keptMinutes: FACTS_KEPT_MINUTES });
}

// ---- number ---------------------------------------------------------------------------------------------------------------------

/** "1,239,290" as a number. Anything else stays the text Sato Hub sent. */
const parsed = (v) => (typeof v === "number" ? v : typeof v === "string" && /^-?\d{1,3}(,\d{3})*(\.\d+)?$|^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.replaceAll(",", "")) : null);
const dashless = (v) => (typeof v === "string" && /^[\s—–-]*$/.test(v) ? null : v);

export async function finding({ slug }, ctx) {
  const body = await ask("number", { slug }, ctx);
  const readAt = ctx.now();
  if (body.slug !== slug && !servedAs(body)) throw mismatch(`it is about ${clean(body.slug ?? "nothing it names", 120)}.`);
  const link = body.url ?? body.page;
  if (typeof link !== "string") throw unexpected("no page for the number");
  // A page about how something is measured holds no figure of its own.
  const page = body.number === undefined;
  const n = parsed(body.number);
  const [venue, chainName, stage] = typeof body.stage === "string" && body.stage.split(" / ").length === 3 ? body.stage.replaceAll("`", "").split(" / ") : [null, null, dashless(body.stage)];
  const sample = dashless(body.sample);
  const f = figure({
    what: page ? body.question : body.title, id: body.slug, venue, chain: chainName, stage, readAt, asOf: body.as_of, source: link, method: body.method,
    ...(n === null && !page ? { value: dashless(body.number), type: "text" } : { value: n, unit: body.unit }),
    missing: page ? { value: "unknown: this page says how the figure is measured and holds no figure itself" } : {},
    sample: parsed(sample),
    note: [sample ? `sample: ${sample}` : null, body.window ? `window: ${body.window}` : null, ...list(body.lines).filter((l) => /^Note:/.test(String(l))), body.cite].filter((s) => typeof s === "string").join(" "),
  });
  // A figure that is text ("12 of 40") still has the unit Sato Hub gave it.
  if (f.value_type === "text" && words(body.unit)) f.unit = words(body.unit);
  const how = body.reproduce?.mcp?.arguments;
  const series = page && isObject(how) && typeof how.venue === "string" && typeof how.stage === "string" ? [`Its readings: research trend --venue ${clean(how.venue, 40)} --stage ${clean(how.stage, 60)}${typeof how.chain === "string" ? ` --chain ${clean(how.chain, 40)}` : ""}`] : [];
  return answer(body, readAt, [f], { notes: series });
}
