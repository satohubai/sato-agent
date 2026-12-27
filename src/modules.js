// The modules an owner can choose for this agent, and which one every command belongs to. The one table: the door (bin/sato-agent.js),
// the spending rules, the approvals and `help` all go by it. test/modules.test.js fails when a command, a form or a kind of spend is
// missing from it.
//
// The choice is `modules` in policy.json, next to the limits and under the same seal (src/integrity.js). No choice = every module.
// "research" is always on. "automation" is the rules of `auto` (src/automation/): a run also needs the module of the command it runs. The five names and what they mean are those of the
// library, @satohub/kit.
//
// Pure: it reads no file and imports nothing that can, so asking which module a command needs loads no wallet, signer or ledger.

import { COMMANDS, findCommand } from "./commands.js";
import { RAISE_DELAY_MS } from "./facts.js";

export const KIT_MODULES = Object.freeze(["research", "trading", "payments", "identity", "automation"]);

/**
 * Commands no choice of modules takes away, and why:
 *   LOOKS   it only looks. It can sign in, or sign its own question, but nothing it does pays, trades or claims anything
 *   LOWERS  it only takes power away, cancels, closes, or records what became of something
 *   UPKEEP  the folder itself (make, put back, repair) and the owner's choices, which have their own waits and approvals
 */
export const LOOKS = "always: it only looks";
export const LOWERS = "always: it only lowers what the agent can do, or closes something";
export const UPKEEP = "always: this folder and the owner's own choices";
export const ALWAYS = Object.freeze([LOOKS, LOWERS, UPKEEP]);

/** Every command of src/commands.js -> its one module, or why it is always there. */
export const COMMAND_MODULES = Object.freeze({
  init: UPKEEP,
  backup: LOOKS, // the addresses and an explanation; the keys are the form below
  restore: UPKEEP,
  "keys migrate": UPKEEP,
  repair: UPKEEP,
  unpause: UPKEEP,
  stop: LOWERS,
  resume: UPKEEP,
  address: LOOKS,
  balance: LOOKS,
  overview: LOOKS,
  report: LOOKS,
  fund: LOOKS,
  chains: LOOKS,
  "notify status": LOOKS,
  "notify log": LOOKS,
  "notify set": UPKEEP,
  "notify remove": LOWERS,
  "notify events": UPKEEP,
  "notify test": UPKEEP,
  "notify flush": UPKEEP,
  "policy show": LOOKS,
  "policy set": UPKEEP,
  "policy cancel": LOWERS,
  send: "payments",
  pay: "payments",
  "sell serve": "payments",
  "sell offer": LOOKS,
  "sell status": LOOKS,
  "sell resolve": LOOKS,
  swap: "trading",
  bridge: "trading",
  "bridge status": LOOKS,
  price: "research",
  token: LOOKS,
  register: "identity",
  join: "identity",
  "passport status": LOOKS,
  "passport pending": LOOKS,
  "passport keep": "identity",
  "passport cancel-claim": LOWERS,
  "passport issue-claim": "identity",
  "passport prove": "identity",
  "passport set-wallet": "identity",
  check: LOOKS,
  recommend: LOOKS,
  search: LOOKS,
  resource: LOOKS,
  skills: LOOKS,
  preflight: LOOKS,
  "install-steps": LOOKS,
  plan: LOOKS,
  agents: LOOKS,
  changes: LOOKS,
  "find-service": LOOKS,
  add: LOOKS,
  create: "research", // it writes a project folder, outside this agent's own
  "ext add": UPKEEP,
  "ext list": LOOKS,
  "ext show": LOOKS,
  "ext call": "research",
  "ext review": UPKEEP,
  "ext enable": UPKEEP,
  "ext disable": LOWERS,
  "ext remove": LOWERS,
  "research market": "research",
  "research token": "research",
  "research economy": "research",
  "research trend": "research",
  "research chain": "research",
  "research contracts": "research",
  "research number": "research",
  "research compare": "research",
  mcp: "research", // each of its tools is also asked for by its own command's row (src/mcp/invoke.js)
  "mcp actions": UPKEEP, // the owner's own choice, with its own approval and wait; each action tool is asked for by its command's row
  history: LOOKS,
  proof: LOOKS,
  status: LOOKS,
  "sign pending": LOOKS,
  reconcile: LOWERS,
  job: LOOKS,
  jobs: LOOKS,
  holds: LOOKS,
  "holds clear": UPKEEP, // it gives budget back, so it takes the owner's approval
  "sign release": UPKEEP, // the same
  "authority shadow-report": LOOKS,
  "auto add": "automation",
  "auto list": LOOKS,
  "auto show": LOOKS,
  "auto pause": LOWERS,
  "auto resume": "automation",
  "auto set": "automation",
  "auto remove": LOWERS,
  "auto runs": LOOKS,
  "auto run-due": "automation",
  "auto daemon": "automation",
  "auto next": LOOKS,
  "settings show": LOOKS,
  "settings set": LOWERS, // --ship-clear and --referrer none; what adds something is a form below
  "referral create": "identity",
  "referral set-payout": "identity",
  "referral show": LOOKS,
  "referral share-text": LOOKS,
  "referral offer": "identity",
  "referral decline": LOWERS,
  buy: "payments", // whatever it is given: a payment link, a product or an x402 link
  checkout: "payments",
  "giftcard search": "payments",
  "giftcard detail": "payments",
  "giftcard buy": "payments",
  "giftcard status": LOOKS,
  order: "payments",
  orders: LOOKS,
  "perps setup": "trading",
  "perps enable": "trading",
  "perps status": LOOKS,
  "perps revoke": LOWERS,
  "perps open": "trading",
  "perps close": LOWERS,
  "perps close-all": LOWERS,
  "perps orders": LOOKS,
  "perps positions": LOOKS,
  "exchange status": LOOKS,
  "exchange balances": LOOKS,
  "exchange products": LOOKS,
  "exchange quote": LOOKS,
  "exchange order": "trading",
  "exchange orders": LOOKS,
  "exchange order-status": LOOKS,
  "exchange cancel": LOWERS,
  "exchange reconcile": LOWERS,
  "exchange enable": "trading",
  "exchange limits": "trading", // a raise; showing and lowering go through the same command
  "exchange disable": LOWERS,
  "wallet list": LOOKS,
  "wallet use": UPKEEP,
  "wallet pair": UPKEEP,
  "wallet unpair": LOWERS,
  doctor: LOOKS,
  // Practice mode: a folder of its own with play money (docs/practice.md).
  "practice start": UPKEEP,
  "practice status": LOOKS,
  "practice reset": UPKEEP,
  "practice stop": LOWERS,
  version: LOOKS,
  help: LOOKS,
});

const REMOVES = /^(none|off|clear)$/i;
const SHIPS = (flags) => Boolean(flags.stdin) || Object.keys(flags).some((f) => f.startsWith("ship-") && f !== "ship-clear" && flags[f] !== undefined);

/**
 * Flags that give a command another power: `needs` comes on top of the command's own row. `usage` is how `help` writes the form;
 * a form without one is never offered there (`bridge` takes no --to today: the funds go to the agent's own address).
 */
export const FORMS = Object.freeze([
  { command: "init", name: "init --import", needs: UPKEEP, on: (f) => Boolean(f.import) },
  { command: "backup", name: "backup --reveal", needs: "payments", on: (f) => Boolean(f.reveal), usage: "backup --reveal", does: "print the wallet's private keys once, for the owner" },
  { command: "backup", name: "backup --to", needs: "payments", on: (f) => f.to !== undefined, usage: "backup --to <file>", does: "write the wallet's private keys to a file, printing none" },
  { command: "order", name: "order --available", needs: "payments", on: (f) => Boolean(f.available) },
  // Sending to another address pays someone. `bridge` reads no --to today, and with trading alone one is refused instead of ignored.
  { command: "bridge", name: "bridge --to", needs: "payments", on: (f) => f.to !== undefined },
  { command: "settings set", name: "settings set --referrer", needs: "trading", on: (f) => f.referrer !== undefined && !REMOVES.test(String(f.referrer).trim()), usage: "settings set --referrer <name|address>", does: "save who shared this kit: each swap then carries it" },
  { command: "settings set", name: "settings set --referrer none", needs: LOWERS, on: (f) => f.referrer !== undefined && REMOVES.test(String(f.referrer).trim()), usage: "settings set --referrer none", does: "remove the referral saved here" },
  { command: "settings set", name: "settings set --ship-*", needs: "payments", on: SHIPS, usage: "settings set --stdin | settings set --ship-name <n> ...", does: "save the shipping address for orders" },
  { command: "settings set", name: "settings set --ship-clear", needs: LOWERS, on: (f) => Boolean(f["ship-clear"]), usage: "settings set --ship-clear", does: "remove the shipping address saved here" },
]);

/** What a reservation in the ledger pays for -> its module (reserve in src/ledger.js; `perp` in src/perps/run.js). */
export const KIND_MODULES = Object.freeze({
  send: "payments",
  x402: "payments",
  order: "payments",
  checkout: "payments",
  swap: "trading",
  bridge: "trading",
  perp: "trading",
  register: "identity",
  register_sent: "identity",
  register_uri: "identity",
  set_agent_wallet: "identity",
});

/** The commands an approval is asked for, where the name in the approval is not the command's own. */
export const INTENT_MODULES = Object.freeze({ "auto add": "automation", "auto resume": "automation", "auto set": "automation", giftcard: "payments", "pay --give-up": "payments", "settings set --referrer": "trading" });

const isModule = (m) => KIT_MODULES.includes(m);

/** `--modules a,b`: names spelled exactly, research added, in the order of KIT_MODULES. An empty list or another word is an error. */
export function parseModules(raw) {
  if (raw === undefined) return undefined;
  const asked = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  if (!asked.length || !asked.every(isModule)) throw new Error(`--modules must be one or more of: ${KIT_MODULES.join(", ")} (comma-separated, spelled like this; research is always on)`);
  return KIT_MODULES.filter((m) => m === "research" || asked.includes(m));
}

/** Is this a `modules` value the kit writes? */
export const validModules = (v) => Array.isArray(v) && v.length > 0 && v.every(isModule);

/** Has this policy ever been given modules, in force or waiting? */
export const speaksOfModules = (p) => Boolean(p) && typeof p === "object" && (Object.hasOwn(p, "modules") || Boolean(p.pending && typeof p.pending === "object" && Object.hasOwn(p.pending, "modules")));

/** A policy's modules as a list. Never chosen = all of them; a value the kit never writes = research alone, so it can only be raised from. */
export const modulesOf = (p) => (p?.modules === undefined ? [...KIT_MODULES] : validModules(p.modules) ? KIT_MODULES.filter((m) => m === "research" || p.modules.includes(m)) : ["research"]);

/**
 * What a parsed policy.json says about modules at `now`: `modules` as written (undefined = never chosen), with a queued change that is
 * due applied, as fold() in src/policy.js does (test/modules.test.js holds the two together), and the change still waiting, if any.
 */
export function modulesInForce(p, now = Date.now()) {
  const queued = p?.pending && typeof p.pending === "object" ? p.pending.modules : undefined;
  const values = queued?.values && typeof queued.values === "object" && Object.hasOwn(queued.values, "modules") ? queued.values : null;
  const due = values !== null && Date.parse(queued.effective_at) <= now;
  return { modules: due ? values.modules : p?.modules, waiting: values !== null && !due ? { modules: modulesOf(values), effective_at: queued.effective_at ?? null } : null };
}

/**
 * The modules a command line needs, ALL of them: [{ name, module }], empty for one that is always there. A word the kit does not know
 * after a command it does (`perps opne`) needs every module of that command's family, so a command nobody listed is never let through.
 */
export function modulesFor(words = [], flags = {}) {
  const row = findCommand(words);
  if (!row) {
    const family = COMMANDS.filter((c) => c.name.startsWith(`${words[0]} `)).map((c) => ({ name: words[0], module: COMMAND_MODULES[c.name] }));
    const forms = FORMS.filter((f) => f.command.startsWith(`${words[0]} `)).map((f) => ({ name: words[0], module: f.needs }));
    return dedupe([...family, ...forms]);
  }
  return dedupe([{ name: row.name, module: COMMAND_MODULES[row.name] ?? "automation" }, ...FORMS.filter((f) => f.command === row.name && f.on(flags)).map((f) => ({ name: f.name, module: f.needs }))]);
}

function dedupe(needs) {
  const seen = new Set();
  return needs.filter(({ module }) => isModule(module) && module !== "research" && !seen.has(module) && seen.add(module));
}

/** What an approval's intent needs, like modulesFor. An intent nobody listed needs every module. */
export function modulesForIntent(intent) {
  const cmd = String(intent?.cmd ?? "");
  const module = INTENT_MODULES[cmd] ?? COMMAND_MODULES[cmd];
  if (module === undefined) return dedupe(KIT_MODULES.map((m) => ({ name: cmd, module: m })));
  return dedupe([{ name: cmd, module }]);
}

/** The owner's command that adds `missing` to what is on now. */
export const addCommand = (enabled, missing) => `sato-agent policy set --modules ${KIT_MODULES.filter((m) => enabled.includes(m) || missing.includes(m)).join(",")}`;

/**
 * The refusal for something outside the chosen modules, or null when `enabled` covers `needs`. `waiting` is a change of modules that was
 * asked for and is not in force yet.
 */
export function moduleRefusal(needs, enabled, waiting = null) {
  const lacking = needs.filter(({ module }) => !enabled.includes(module));
  if (!lacking.length) return null;
  const missing = lacking.map(({ module }) => module);
  // What is already waiting stays in the command: a new list takes the place of the one that waits.
  const kept = (waiting?.modules ?? []).filter((m) => !enabled.includes(m) && !missing.includes(m));
  const command = addCommand([...enabled, ...kept], missing);
  const hours = RAISE_DELAY_MS / 3_600_000;
  const coming = waiting && missing.every((m) => waiting.modules.includes(m));
  const next = coming
    ? `Adding it was asked for and takes effect at ${waiting.effective_at}; until then this stays refused.`
    : `Only the owner can add it: \`${command}\`. That command is for the owner; an AI never runs it by itself. It is a raise: it takes effect ${hours} hours later${kept.length ? `, and the wait for ${kept.join(", ")} starts again` : ""}.`;
  return {
    rule: "module_not_enabled",
    limit: enabled,
    observed: missing,
    message: `\`${lacking[0].name}\` needs the ${missing.join(" and the ")} module${missing.length > 1 ? "s" : ""}, and the owner chose ${enabled.join(", ")} for this agent. Nothing was signed or sent. ${next}`,
    command,
    ...(coming ? { effective_at: waiting.effective_at } : {}),
  };
}

/** The same for one reservation, by its kind. A kind nobody listed is refused while modules are chosen. */
export function kindRefusal(policy, kind) {
  if (!policy || policy.modules === undefined) return null;
  const module = KIND_MODULES[kind];
  return moduleRefusal([{ name: String(kind), module: module ?? "automation" }], module ? modulesOf(policy) : ["research"], modulesInForce(policy).waiting);
}

/** The refusal when the owner's choice cannot be read or does not match its seal, or nothing can say that none was made. It names the file and nothing that is in it. */
export const unreadableRefusal = (file) => ({
  rule: "modules_unreadable",
  limit: null,
  observed: null,
  message: `which modules the owner chose for this agent, if any, cannot be told: ${file}, or the seal or ledger beside it, is missing, damaged or was changed outside the kit. Nothing that pays, trades or signs is done until that is settled. Change nothing and tell the owner; only the owner can ask for \`sato-agent repair\`. If a repair removed the limits, the owner sets them again with \`policy set\`, --modules included.`,
});

// ---------- what `help` shows when modules are chosen ----------

const available = (needs, enabled) => !isModule(needs) || needs === "research" || enabled.includes(needs);

/** Everything left out by a choice: [{ command, module }], in the order of the command table. */
export function leftOut(enabled) {
  const out = [];
  for (const c of COMMANDS) {
    const module = COMMAND_MODULES[c.name];
    if (!available(module, enabled)) out.push({ command: c.name, module });
    else for (const f of FORMS) if (f.command === c.name && f.usage && !available(f.needs, enabled)) out.push({ command: f.name, module: f.needs });
  }
  return out;
}

/** Why something is left out, for the end of `help`. `state` is moduleState() of src/grants.js. */
function whyLeftOut(enabled, state) {
  const hours = RAISE_DELAY_MS / 3_600_000;
  if (state.unreadable) return unreadableRefusal(state.unreadable).message;
  return `The owner chose these modules for this agent: ${enabled.join(", ")}. What belongs to another module is refused. The owner adds one with \`sato-agent policy set --modules <list>\` (a raise: it takes effect ${hours} hours later) and removes one the same way (at once). Looking, cancelling, closing and \`reconcile\` always work.`;
}

const GAP = 41;
const line = (usage, does) => (usage.length + 2 < GAP - 1 ? `  ${usage}`.padEnd(GAP) + does : `  ${usage}\n${" ".repeat(GAP)}${does}`);

/** One head line of `help` ("  bridge status [--id <id>]   ..."), as the commands it names: [{ row, usage }]. */
function headOf(text) {
  const usage = text.slice(2).split(/ {2,}/)[0];
  return usage.split(" | ").map((part) => ({ row: findCommand(part.split(" ").filter((w) => /^[a-z][a-z-]*$/.test(w)).slice(0, 2), { restore: part.startsWith("init --import") }), usage: part })).filter((h) => h.row);
}

/**
 * The text of `help` with only what this agent may run. A block whose commands are all there stays as it is; of a block that is only
 * partly there, each command that is there is listed with its own line. What was left out, and why, comes last.
 */
export function helpFor(text, state) {
  if (!state.chosen && !state.unreadable) return text;
  const enabled = state.unreadable ? ["research"] : state.chosen;
  const lines = text.split("\n");
  const isHead = (l) => /^ {2}[a-z]/.test(l);
  const first = lines.findIndex(isHead);
  let end = lines.length;
  for (let i = first; i < lines.length; i++) if (lines[i] === "") { end = i; break; }
  const kept = [];
  for (let i = first; i < end; ) {
    const heads = [];
    const block = [];
    while (i < end && isHead(lines[i])) {
      heads.push(...headOf(lines[i]));
      block.push(lines[i++]);
    }
    while (i < end && !isHead(lines[i])) block.push(lines[i++]);
    const items = heads.flatMap(({ row, usage }) => {
      const forms = FORMS.filter((f) => f.command === row.name && f.usage);
      const own = forms.length && row.name === "settings set" ? [] : [{ needs: COMMAND_MODULES[row.name], usage: usage.replace(/ \[--reveal\]/, ""), does: row.summary }];
      return [...own, ...forms.map((f) => ({ needs: f.needs, usage: f.usage, does: f.does }))];
    });
    if (items.every((x) => available(x.needs, enabled))) kept.push(...block);
    else kept.push(...items.filter((x) => available(x.needs, enabled)).map((x) => line(x.usage, x.does)));
  }
  const out = leftOut(enabled);
  const byModule = KIT_MODULES.map((m) => [m, out.filter((x) => x.module === m).map((x) => x.command)]).filter(([, names]) => names.length);
  return [...lines.slice(0, first), ...kept, "", `Left out. ${whyLeftOut(enabled, state)}`, ...byModule.map(([m, names]) => `  ${m}: ${names.join(", ")}`), ...lines.slice(end)].join("\n");
}

/** The same for `help --json` (src/machine.js helpDocument): the command list without what is left out, and a `modules` field. */
export function documentFor(document, state) {
  if (!state.chosen && !state.unreadable) return document;
  const enabled = state.unreadable ? ["research"] : state.chosen;
  return {
    ...document,
    commands: document.commands.filter((c) => available(COMMAND_MODULES[c.command], enabled)),
    modules: { chosen: state.unreadable ? null : enabled, unreadable: Boolean(state.unreadable), left_out: leftOut(enabled), why: whyLeftOut(enabled, state) },
  };
}
