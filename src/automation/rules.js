// What a rule is: built from the flags of `auto add`, held to a fixed list of commands and options, described in plain words, and
// turned into the exact command line each run executes. Pure: nothing here reads a file, asks a network or signs.
//
// A rule can only name a command and options listed in ACTIONS. It can never carry `--approve`, `--skip-check`, a header or any
// other option, so a run has exactly the checks and limits a person typing the command has.

import { createHash } from "node:crypto";
import { chainlinkFeed, chainsWith, getChain, isKnownChain, isStableSymbol, labelOf, oracleChainOf, orList, priceName, stablesOf } from "../chains.js";
import { UsageError } from "../errors.js";
import { parseSchedule } from "./schedule.js";

export const TYPES = ["recurring", "when", "limit", "stop", "rebalance"];
export const MISSED = ["skip", "run_one"];
/** How far off its weight an asset is before a rebalance swaps, in percentage points. The owner can set any other, 0 included. */
export const DEFAULT_DRIFT_PCT = 5;
/** What is left in the gas coin and never counted by a rebalance, in USD. The owner can set any other, 0 included. */
export const DEFAULT_KEEP_GAS_USD = 2;
/**
 * The form of a rule since v0.8.0: a cap the owner did not set is null and never binds. A rule without it was saved by a kit up to
 * v0.7.4, which wrote its own defaults (OLD_DEFAULTS) where the owner typed nothing (`oldDefaults` below).
 */
export const RULE_FORMAT = 2;
const OLD_DEFAULTS = { "max-failures": 3, cooldown: 3_600_000, "max-swaps": 3 };

/** After a run that started and failed, the next waits this long, twice as long each time it fails again, up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 3_600_000;

const UNIT = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * The commands a rule may run. `takes`: its options (true = required). `spends`: it can move money, so the owner's caps, the dry run
 * and the approval mode apply. `dry`: the command has a dry run.
 */
export const ACTIONS = Object.freeze({
  swap: { words: ["swap"], takes: { chain: true, from: true, to: true, amount: true, "slippage-bps": false }, spends: true, dry: true },
  send: { words: ["send"], takes: { chain: true, to: true, amount: true, asset: false }, spends: true, dry: true },
  pay: { words: ["pay"], takes: { url: true, chain: false, method: false, data: false }, spends: true, dry: true, positional: "url" },
  "perps-open": { words: ["perps", "open"], takes: { market: true, side: true, size: true, leverage: true, "slippage-bps": false }, spends: true, dry: false },
  "perps-close": { words: ["perps", "close"], takes: { market: true, "slippage-bps": false }, spends: true, dry: false, reduces: true },
  balance: { words: ["balance"], takes: {} },
  overview: { words: ["overview"], takes: { chain: false } },
  price: { words: ["price"], takes: { chain: true, from: true, to: true, amount: true } },
  changes: { words: ["changes"], takes: {}, fixed: ["--no-save"] },
  status: { words: ["status"], takes: {} },
  history: { words: ["history"], takes: {} },
  reconcile: { words: ["reconcile"], takes: {} },
});

/** Every flag that belongs to a command a rule runs. One that the rule's command does not take is refused, never dropped. */
const ACTION_FLAGS = ["chain", "from", "to", "amount", "asset", "slippage-bps", "url", "method", "data", "market", "side", "size", "leverage"];
/** Flags no rule can hold. */
const NEVER = ["skip-check", "header", "collect", "give-up", "dry-run-child"];
/** Automation's own flags that are about every rule or the daemon, not about one rule. */
const NOT_A_RULES = { "max-rules": "auto set all --max-rules <n|none>", every: "auto daemon --every <10s>" };
const CONDITION_FLAGS = ["price", "balance", "changes", "slug", "above", "below"];
const BY_TYPE = {
  recurring: ["schedule", "missed"],
  when: [...CONDITION_FLAGS, "cooldown", "repeat", "once"],
  limit: ["max-price", "min-price", "once", "cooldown"],
  stop: ["trigger", "max-price", "min-price", "once", "cooldown"],
  rebalance: ["schedule", "missed", "weights", "drift", "max-swaps", "keep-gas"],
};
const TYPE_FLAGS = [...new Set(Object.values(BY_TYPE).flat())];

const need = (why) => new UsageError(why);
const positive = (v, what) => {
  if (!/^\d{1,15}(\.\d{1,18})?$/.test(String(v)) || !(Number(v) > 0)) throw need(`${what} must be a number above 0`);
  return Number(v);
};
const orZero = (v, what) => (/^0+(\.0+)?$/.test(String(v)) ? 0 : positive(v, what));
const whole = (v, what) => {
  if (!/^\d{1,15}$/.test(String(v)) || Number(v) < 1) throw need(`${what} must be a whole number, 1 or more`);
  return Number(v);
};
export function duration(v, what) {
  const m = /^(\d{1,5})([smhd])$/.exec(String(v));
  if (!m || !(Number(m[1]) > 0)) throw need(`${what} is written like 30s, 30m, 6h or 7d`);
  return Number(m[1]) * UNIT[m[2]];
}
/** A cap the owner may leave out: null (no cap) when it is not given or is `none`, else what `read` makes of it. */
const orNone = (v, what, read) => (v === undefined || v === "none" ? null : read(v, what));
/** Any slippage a swap itself takes (src/swap/run.js). */
const slippageBps = (v) => {
  if (!/^\d{1,4}$/.test(String(v)) || Number(v) < 1) throw need("--slippage-bps must be a whole number of basis points from 1 to 9999");
  return String(Number(v));
};
/** `--retry-wait`: null (the growing wait) for `auto` or nothing, 0 for `none`, else a fixed wait. */
const retryWait = (v) => (v === undefined || v === "auto" ? null : v === "none" ? 0 : duration(v, "--retry-wait"));
const driftOf = (v) => {
  const drift = orZero(v, "--drift");
  if (drift >= 100) throw need("--drift is a number of percentage points under 100");
  return drift;
};
const keepGas = (v) => (v === "none" ? 0 : orZero(v, "--keep-gas"));
/** A date, or a time from now (`30d`), as the owner typed it. */
export function expiryAt(typed, from) {
  if (typed === null) return null;
  if (/^\d{1,5}[mhd]$/.test(typed)) return new Date(from + duration(typed, "--expires")).toISOString();
  const at = Date.parse(typed);
  if (!/^\d{4}-\d\d-\d\d(T[\d:.]+(Z|[+-]\d\d:\d\d))?$/.test(typed) || !Number.isFinite(at)) throw need("--expires is a date (2027-01-31 or 2027-01-31T12:00:00Z) or a time from now (30d)");
  return new Date(at).toISOString();
}

const chainIn = (chain, feature) => {
  const c = String(chain ?? "").toLowerCase();
  if (!chainsWith(feature).includes(c)) throw need(`--chain must be one of: ${orList(chainsWith(feature))}`);
  return c;
};

/** The name of the independent price for this asset on this chain, or null when there is none. */
export function oracleOf(chain, symbol) {
  if (!isKnownChain(chain)) return null;
  const s = String(symbol ?? "").toUpperCase();
  const native = getChain(chain).native;
  let asset = null;
  if (s === native.symbol.toUpperCase() || s === `W${native.symbol.toUpperCase()}`) asset = native.oracle;
  else if (["ETH", "WETH"].includes(s)) asset = "ETH";
  else if (["BTC", "CBBTC", "WBTC", "BTCB"].includes(s)) asset = "BTC";
  else if (s === "SOL") asset = "SOL";
  return asset && chainlinkFeed(oracleChainOf(chain), asset) ? asset : null;
}

function actionOf(flags, doing) {
  const action = ACTIONS[doing];
  if (!action) throw need(`--do must be one of: ${orList(Object.keys(ACTIONS))}`);
  for (const f of ACTION_FLAGS) {
    // `--chain` also says where a condition is read.
    if (f !== "chain" && flags[f] !== undefined && !(f in action.takes)) throw need(`--${f} is not an option of \`${action.words.join(" ")}\``);
  }
  const args = {};
  for (const [name, required] of Object.entries(action.takes)) {
    const v = flags[name];
    if (v === undefined) {
      if (required) throw need(`\`${action.words.join(" ")}\` needs --${name}`);
      continue;
    }
    const text = String(v);
    if (!text || text.length > 2000 || /[\u0000-\u001f\u007f]/.test(text)) throw need(`--${name} is not usable`);
    args[name] = text;
  }
  if (args.url !== undefined && !/^https?:\/\/\S+$/.test(args.url)) throw need("--url must be an http(s) address");
  if (args.chain !== undefined) args.chain = args.chain.toLowerCase();
  if (doing === "swap") chainIn(args.chain, "swap");
  if (doing === "send") chainIn(args.chain, "send");
  if (args.amount !== undefined && args.amount !== "all") positive(args.amount, "--amount");
  if (args.size !== undefined) positive(args.size, "--size");
  return { do: doing, args };
}

function conditionOf(flags, action) {
  const named = ["price", "balance"].filter((k) => flags[k] !== undefined);
  if (flags.changes) named.push("changes");
  if (named.length !== 1) throw need("a `when` rule has one condition: --price <asset>, --balance <asset> or --changes");
  const [kind] = named;
  if (kind === "changes") {
    if (flags.above !== undefined || flags.below !== undefined) throw need("--changes takes no --above or --below");
    if (flags.slug !== undefined && !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(flags.slug)) throw need("--slug is a listing's name in the library");
    return { kind, slug: flags.slug ?? null };
  }
  if (flags.slug !== undefined) throw need("--slug goes with --changes");
  if ((flags.above === undefined) === (flags.below === undefined)) throw need(`--${kind} needs one of --above <n> or --below <n>`);
  const side = flags.above !== undefined ? "above" : "below";
  const level = Number(positive(flags[side], `--${side}`));
  const chain = String(flags.chain ?? action.args.chain ?? "base").toLowerCase();
  if (!isKnownChain(chain)) throw need("--chain is not one the kit knows");
  const asset = String(flags[kind]).toUpperCase();
  if (kind === "price") {
    const oracle = oracleOf(chain, asset);
    if (!oracle) throw need(`there is no independent price for ${asset.slice(0, 20)} on ${labelOf(chain)}, so no rule is built on its price. Only the chain's coin, BTC and SOL (where Chainlink publishes them) have one`);
    return { kind, asset, oracle, chain, side, level };
  }
  const held = [...stablesOf(chain).map(([s]) => s.toUpperCase()), getChain(chain).native.symbol.toUpperCase()];
  if (!held.includes(asset)) throw need(`\`balance\` shows ${orList(held)} on ${labelOf(chain)}`);
  return { kind, asset, chain, side, level };
}

/** A limit or stop order: a swap between a stablecoin and an asset with an independent price, fired by that price. */
function orderOf(type, flags) {
  const action = actionOf(flags, "swap");
  const { chain, from, to, amount } = action.args;
  if (amount === "all") throw need(`a ${type} order takes a number for --amount`);
  const fromStable = isStableSymbol(chain, from);
  if (fromStable === isStableSymbol(chain, to)) throw need(`a ${type} order swaps between a stablecoin and another asset`);
  const buying = fromStable;
  const asset = String(buying ? to : from).toUpperCase();
  const oracle = oracleOf(chain, asset);
  if (!oracle) throw need(`there is no independent price for ${asset.slice(0, 20)} on ${labelOf(chain)}, so no ${type} order is built on it`);
  const max = flags["max-price"] === undefined ? null : positive(flags["max-price"], "--max-price");
  const min = flags["min-price"] === undefined ? null : positive(flags["min-price"], "--min-price");
  if (max !== null && !buying) throw need("--max-price is the bound of a buy (a stablecoin sold); a sale takes --min-price");
  if (min !== null && buying) throw need("--min-price is the bound of a sale; a buy takes --max-price");
  let side;
  let level;
  if (type === "limit") {
    level = buying ? max : min;
    if (level === null) throw need(buying ? "a limit buy needs --max-price" : "a limit sale needs --min-price");
    side = buying ? "below" : "above";
  } else {
    if (flags.trigger === undefined) throw need("a stop order needs --trigger <price>");
    level = positive(flags.trigger, "--trigger");
    side = buying ? "above" : "below";
  }
  const bound = buying ? max : min;
  // The least the transaction may pay out for the price to be within the bound. It is what `swap --min-out` holds the swap to.
  const minOut = bound === null ? null : roundUp(buying ? Number(amount) / bound : Number(amount) * bound);
  return { action, when: { kind: "price", asset, oracle, chain, side, level }, bound: bound === null ? null : { [buying ? "max_price" : "min_price"]: bound, min_out: minOut } };
}

const roundUp = (n) => (Math.ceil(n * 1e8) / 1e8).toFixed(8).replace(/\.?0+$/, "");

function rebalanceOf(flags) {
  const chain = chainIn(flags.chain, "swap");
  const native = getChain(chain).native.symbol.toUpperCase();
  const stables = stablesOf(chain).map(([s]) => s.toUpperCase());
  const known = [...stables, ...(oracleOf(chain, native) ? [native] : [])];
  if (!flags.weights) throw need("a rebalance needs --weights, like USDC=50,ETH=50");
  const weights = {};
  for (const part of String(flags.weights).split(",")) {
    const m = /^\s*([A-Za-z0-9]{2,10})\s*=\s*(\d{1,3}(\.\d{1,2})?)\s*$/.exec(part);
    const symbol = m?.[1].toUpperCase();
    if (!m || !known.includes(symbol)) throw need(`--weights names ${orList(known)} on ${labelOf(chain)}, each as SYMBOL=percent`);
    if (Object.hasOwn(weights, symbol)) throw need(`--weights names ${symbol} twice`);
    weights[symbol] = Number(m[2]);
  }
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  if (Object.keys(weights).length < 2 || Math.abs(total - 100) > 0.001) throw need("--weights needs at least two assets, adding up to 100");
  return {
    chain,
    weights,
    drift_pct: flags.drift === undefined ? DEFAULT_DRIFT_PCT : driftOf(flags.drift),
    max_swaps: orNone(flags["max-swaps"], "--max-swaps", whole),
    keep_gas_usd: flags["keep-gas"] === undefined ? DEFAULT_KEEP_GAS_USD : keepGas(flags["keep-gas"]),
    slippage_bps: flags["slippage-bps"] === undefined ? null : slippageBps(flags["slippage-bps"]),
  };
}

export function capsOf(flags) {
  const usd = (f) => (flags[f] === undefined || flags[f] === "none" ? null : positive(flags[f], `--${f}`));
  const expires = flags.expires === undefined || flags.expires === "none" ? null : String(flags.expires);
  if (expires !== null) expiryAt(expires, 0);
  return {
    max_usd_per_run: usd("max-usd-per-run"),
    max_usd_per_day: usd("max-usd-per-day"),
    max_runs: flags["max-runs"] === undefined || flags["max-runs"] === "none" ? null : whole(flags["max-runs"], "--max-runs"),
    expires,
  };
}

/**
 * The definition of a rule from the command line. Everything in it is what the owner approves, so it holds only what was typed and
 * fixed defaults: no id and no clock.
 */
export function buildRule(type, flags) {
  if (!TYPES.includes(type)) throw need(`auto add <${TYPES.join("|")}>`);
  for (const f of NEVER) if (flags[f] !== undefined) throw need(`--${f} cannot be part of a rule`);
  for (const [f, where] of Object.entries(NOT_A_RULES)) if (flags[f] !== undefined) throw need(`--${f} is not part of a rule: \`sato-agent ${where}\``);
  for (const f of TYPE_FLAGS) if (flags[f] !== undefined && !BY_TYPE[type].includes(f)) throw need(`--${f} is not an option of \`auto add ${type}\``);
  const def = { type, name: flags.name ? String(flags.name).slice(0, 60) : null };

  if (type === "rebalance") {
    for (const f of ACTION_FLAGS) if (!["chain", "slippage-bps"].includes(f) && flags[f] !== undefined) throw need(`--${f} is not an option of \`auto add rebalance\``);
    if (flags.do !== undefined) throw need("a rebalance makes its own swaps: it takes no --do");
    def.rebalance = rebalanceOf(flags);
    def.action = { do: "swap", args: { chain: def.rebalance.chain } };
  } else if (type === "limit" || type === "stop") {
    if (flags.do !== undefined && flags.do !== "swap") throw need(`a ${type} order is a swap`);
    Object.assign(def, orderOf(type, flags));
  } else {
    if (!flags.do) throw need(`auto add ${type} needs --do <${Object.keys(ACTIONS).join("|")}>`);
    def.action = actionOf(flags, flags.do);
    if (type === "when") def.when = conditionOf(flags, def.action);
  }

  if (type === "recurring" || type === "rebalance") {
    if (!flags.schedule) throw need(`auto add ${type} needs --schedule`);
    parseSchedule(flags.schedule);
    def.schedule = String(flags.schedule).trim().replace(/\s+/g, " ");
    def.missed = flags.missed ?? "skip";
    if (!MISSED.includes(def.missed)) throw need("--missed is skip or run_one");
  } else {
    // Once is the default; `--once` says it out loud.
    if (flags.once && flags.repeat) throw need("--once and --repeat say opposite things: give one, or neither (then it runs once)");
    def.repeat = Boolean(flags.repeat) && type === "when";
    def.cooldown_ms = orNone(flags.cooldown, "--cooldown", duration);
  }
  def.max_failures = orNone(flags["max-failures"], "--max-failures", whole);
  def.retry_wait_ms = retryWait(flags["retry-wait"]);
  def.caps = capsOf(flags);
  def.format = RULE_FORMAT;
  return def;
}

const savedAt = { "max-failures": (r) => r.max_failures, cooldown: (r) => r.cooldown_ms, "max-swaps": (r) => r.rebalance?.max_swaps };

/**
 * The caps of a rule saved by a kit up to v0.7.4 that hold exactly what that kit filled in. `kit`: it did, for certain, so they do
 * not bind (a limit or stop order took no --cooldown). `unsure`: the owner may have typed the same number, so they stay.
 * `typed`: the flags the ledger shows the owner set on this rule later (`auto set`), which are theirs whatever the number.
 */
export function oldDefaults(rule, typed = []) {
  if (rule.format) return { kit: [], unsure: [] };
  const same = Object.keys(OLD_DEFAULTS).filter((f) => savedAt[f](rule) === OLD_DEFAULTS[f] && !typed.includes(f));
  const byKit = (f) => f === "cooldown" && (rule.type === "limit" || rule.type === "stop");
  return { kit: same.filter(byKit), unsure: same.filter((f) => !byKit(f)) };
}

/** The least time between two firings of a condition, in milliseconds. 0: none was set. */
export const cooldownOf = (rule, typed = []) => (oldDefaults(rule, typed).kit.includes("cooldown") ? 0 : (rule.cooldown_ms ?? 0));

/**
 * The least time between two failures that count toward --max-failures, in milliseconds. A limit or stop order saved by a kit up to
 * v0.7.4 tried once an hour, so its 3 failures took hours. It now looks every minute: counted at that pace, a few minutes without a
 * price would switch a stop-loss off.
 */
export const failureSpacingOf = (rule, typed = []) => (oldDefaults(rule, typed).kit.includes("cooldown") ? OLD_DEFAULTS.cooldown : 0);

/** How long a rule waits after its `tries`th failure in a row of a run that started. */
export const retryWaitOf = (rule, tries) => rule.retry_wait_ms ?? Math.min(RETRY_FIRST_MS * 2 ** Math.min(tries - 1, 20), RETRY_MAX_MS);

/** Can this rule move money? */
export const spends = (def) => Boolean(ACTIONS[def.action.do]?.spends);

/** The command line of one run: `{ words, args, positionals }`. `extra` overrides options (a rebalance's swaps). */
export function commandOf(def, extra = {}) {
  const action = ACTIONS[def.action.do];
  const all = { ...def.action.args, ...extra };
  if (def.bound?.min_out) all["min-out"] = def.bound.min_out;
  const positionals = action.positional ? [all[action.positional]] : [];
  const args = [...Object.entries(all).filter(([k]) => k !== action.positional).map(([k, v]) => `--${k}=${v}`), ...(action.fixed ?? [])];
  return { words: action.words, args, positionals };
}

/** An address as it is shown: what follows `?` in a link can hold a key, so it is left out. */
export const shownUrl = (url) => String(url).replace(/\?.*$/s, "?…").replace(/^(https?:\/\/)[^/@]*@/i, "$1…@");

const quoted = (v) => (/^[A-Za-z0-9._:\/@=…?-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);

/** What the shown command leaves out (a pay rule's body, and what follows `?` in its link), each with its size and digest. */
export function hiddenParts(def) {
  const { url, data } = def.action?.args ?? {};
  const at = url === undefined ? -1 : String(url).indexOf("?");
  return [["request body", "data", data], ["query of the link (after `?`)", "query", at < 0 ? undefined : String(url).slice(at + 1)]]
    .filter(([, , v]) => v !== undefined)
    .map(([what, key, v]) => ({ what, key, value: String(v), bytes: Buffer.byteLength(String(v)), sha256: createHash("sha256").update(String(v)).digest("hex") }));
}

/** The command as a person would type it, for showing. */
export function commandText(def, extra) {
  const { words, args, positionals } = commandOf(def, extra);
  const shown = args.map((a) => {
    const eq = a.indexOf("=");
    if (eq < 0) return a;
    const name = a.slice(0, eq);
    return `${name} ${name === "--data" ? "'…'" : quoted(a.slice(eq + 1))}`;
  });
  return ["sato-agent", ...words, ...shown, ...positionals.map((p) => quoted(shownUrl(p)))].join(" ");
}

export const span = (ms) => {
  const unit = ["d", "h", "m"].find((u) => ms % UNIT[u] === 0) ?? "s";
  return `${ms / UNIT[unit]}${unit}`;
};

/** What a rule does after a failure, in one line. */
function failureText(def) {
  const wait = def.retry_wait_ms === 0 ? "it does not wait before the next one" : `the next one waits ${def.retry_wait_ms ? span(def.retry_wait_ms) : `${span(RETRY_FIRST_MS)}, then twice as long each time, up to ${span(RETRY_MAX_MS)}`}, since a failed try can cost network fees`;
  const after = spends(def) ? ` After a run that was started and failed, ${wait}.` : "";
  return `${def.max_failures == null ? "It stays on after a failure." : `It turns itself off after ${def.max_failures} failure${def.max_failures === 1 ? "" : "s"} in a row.`}${after}`;
}

function capsText(caps) {
  const parts = [
    caps.max_usd_per_run === null ? null : `at most $${caps.max_usd_per_run} a run`,
    caps.max_usd_per_day === null ? null : `at most $${caps.max_usd_per_day} in any 24 hours`,
    caps.max_runs === null ? null : `${caps.max_runs} run${caps.max_runs === 1 ? "" : "s"} in all`,
    caps.expires === null ? null : `ends ${/^\d+[mhd]$/.test(caps.expires) ? `${caps.expires} after it is approved` : caps.expires}`,
  ].filter(Boolean);
  return parts.length ? `The rule's own caps: ${parts.join(", ")}.` : "The rule has no caps of its own.";
}

/** The rule in plain words, as lines. */
export function describe(def) {
  const what = () => `\`${commandText(def)}\``;
  const w = def.when;
  const condition = !w
    ? null
    : w.kind === "changes"
      ? `Sato Hub's change feed shows something new${w.slug ? ` about ${w.slug}` : ""}`
      : `the ${w.kind === "price" ? `independent (${priceName()}) price of ${w.asset} in USD` : `${w.asset} balance on ${labelOf(w.chain)}`} is at or ${w.side} ${w.level}`;
  const lines = [];
  if (def.type === "recurring") lines.push(`Runs ${what()} on the schedule "${def.schedule}".`);
  if (def.type === "when") lines.push(`When ${condition}, runs ${what()}. ${!def.repeat ? "It runs once." : def.cooldown_ms ? `It can run again after ${span(def.cooldown_ms)} while the condition holds.` : "It runs again at every look while the condition holds (`--cooldown 1h` would space the runs)."}`);
  if (def.type === "limit" || def.type === "stop") {
    lines.push(`A ${def.type} order: when ${condition}, runs ${what()} once.`);
    if (def.bound) lines.push(`The swap is refused unless the least it can pay out is ${def.bound.min_out} ${String(def.action.args.to).toUpperCase()} (a price no ${def.bound.max_price !== undefined ? `higher than ${def.bound.max_price}` : `lower than ${def.bound.min_price}`}).`);
    else lines.push("It has no price bound: once triggered it swaps at the price of that moment, held to the slippage.");
    if (def.bound && def.action.args.chain === "solana") lines.push("On Solana, a quote that expires before it is signed is rebuilt once, and the rebuilt one is held to the same bound before signing.");
  }
  if (w && !def.repeat) lines.push("A run that was refused, or that failed with nothing spent, does not use up its one time; a run that was cut off does, whatever it did. `auto resume` lets it run once more.");
  if (def.type === "rebalance") {
    const r = def.rebalance;
    lines.push(`On the schedule "${def.schedule}", brings ${labelOf(r.chain)} holdings back to ${Object.entries(r.weights).map(([s, p]) => `${p}% ${s}`).join(", ")} when one is off by more than ${r.drift_pct} points${r.max_swaps == null ? "" : `, with at most ${r.max_swaps} swap${r.max_swaps === 1 ? "" : "s"} a run`}. ${r.keep_gas_usd > 0 ? `$${r.keep_gas_usd} of the gas coin is left out.` : "None of the gas coin is kept back."} Stablecoins are counted as $1.`);
  }
  if (def.missed) lines.push(def.missed === "skip" ? "A run missed while this was not running is recorded, not made up." : "After a gap, at most one missed run is made up.");
  for (const h of hiddenParts(def)) lines.push(`The ${h.what} is not shown here: ${h.bytes} bytes, sha256 ${h.sha256}. \`sato-agent auto show <id>\` prints it in full in a terminal.`);
  lines.push(capsText(def.caps), failureText(def));
  if (spends(def)) lines.push("Every run is held to the wallet's limits, checks and fees as if it were typed, and asks no one.");
  return lines;
}

/** A cap lets more through when it goes up or away. Null: no cap. */
export const moreThan = (was, is) => (was ?? null) !== null && (is === null || is > was);
const isRebalance = (def) => def.type === "rebalance";
const missedOf = (v) => {
  if (!MISSED.includes(v)) throw need("--missed is skip or run_one");
  return v;
};

/** The fields `auto set` can change, how each is read, and whether a new value lets the rule do more. */
const CHANGES = {
  "max-usd-per-run": { at: ["caps", "max_usd_per_run"], wider: moreThan },
  "max-usd-per-day": { at: ["caps", "max_usd_per_day"], wider: moreThan },
  "max-runs": { at: ["caps", "max_runs"], wider: moreThan },
  expires: { at: ["caps", "expires"], wider: (was, is, rule, now) => rule.expires_at !== null && (is === null || Date.parse(expiryAt(is, now)) > Date.parse(rule.expires_at)) },
  "max-failures": { at: ["max_failures"], read: (v) => orNone(v, "--max-failures", whole), wider: moreThan },
  "retry-wait": { at: ["retry_wait_ms"], read: retryWait, wider: (was, is, rule) => retryWaitOf({ retry_wait_ms: is }, 1) < retryWaitOf(rule, 1) || (is !== null && is < RETRY_MAX_MS && (was ?? null) === null) },
  cooldown: { at: ["cooldown_ms"], read: (v) => orNone(v, "--cooldown", duration), wider: (was, is) => (is ?? 0) < (was ?? 0), of: (def) => def.cooldown_ms !== undefined },
  missed: { at: ["missed"], read: missedOf, wider: (was, is) => was === "skip" && is === "run_one", of: (def) => def.missed !== undefined },
  "max-swaps": { at: ["rebalance", "max_swaps"], read: (v) => orNone(v, "--max-swaps", whole), wider: moreThan, of: isRebalance },
  drift: { at: ["rebalance", "drift_pct"], read: driftOf, wider: (was, is) => is < was, of: isRebalance },
  "keep-gas": { at: ["rebalance", "keep_gas_usd"], read: keepGas, wider: (was, is) => is < was, of: isRebalance },
};
export const SET_FLAGS = Object.freeze(Object.keys(CHANGES));

/** Does this `auto set` flag mean anything for this rule? */
export const applies = (rule, flag) => !CHANGES[flag].of || CHANGES[flag].of(rule);
/** `--max-rules` of `auto set all`: how many rules this folder may hold, or null for any number. */
export const maxRulesOf = (v) => orNone(v, "--max-rules", whole);

/** `auto set`'s flags against a rule: `{ typed, changes: [{ flag, at, value, wider }], widens }`. */
export function changesOf(rule, flags, now) {
  if (flags["max-rules"] !== undefined) throw need("--max-rules is about all the rules: `sato-agent auto set all --max-rules <n|none>`");
  const typed = Object.fromEntries(SET_FLAGS.filter((f) => flags[f] !== undefined).map((f) => [f, String(flags[f])]));
  if (!Object.keys(typed).length) throw need(`auto set <id|all> takes ${SET_FLAGS.map((f) => `--${f}`).join(", ")} (a cap can be \`none\`), and \`all\` also --max-rules`);
  const caps = capsOf(flags);
  const changes = [];
  let widens = false;
  for (const [flag, text] of Object.entries(typed)) {
    const spec = CHANGES[flag];
    if (!applies(rule, flag)) throw need(`--${flag} does not apply to a ${rule.type} rule`);
    const value = spec.read ? spec.read(text) : caps[spec.at[1]];
    const was = spec.at.reduce((o, k) => o[k], rule);
    const wider = spec.wider(was, value, rule, now);
    widens ||= wider;
    changes.push({ flag, at: spec.at, value, wider });
  }
  return { typed, changes, widens };
}

export function applyChanges(rule, changes, now) {
  const next = structuredClone(rule);
  for (const { at, value } of changes) {
    if (at.length === 2) next[at[0]][at[1]] = value;
    else next[at[0]] = value;
    if (at[1] === "expires") next.expires_at = expiryAt(value, now);
  }
  return next;
}
