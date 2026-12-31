// What `sato-agent mcp` does with a tool: whether it is offered now, whether its input may be used, and one run of its command.
// It knows nothing of MCP (src/mcp/server.js does), so another transport can take that file's place.
//
// A command runs as a child process of its own, not in this one, because then
//   - it goes through the same door as when it is typed: the owner's modules are asked again, and its one JSON document has already lost
//     RPC addresses, approval codes and key-shaped words (src/machine.js);
//   - nothing it prints can reach this process's standard output, which carries protocol messages only;
//   - a run that hangs or answers without end is killed, and so is every run when the client leaves.
// No shell is involved, and the command's name is fixed by the tool's row in src/mcp/tools.js. A caller's value is always the text after
// "=" of one named option, or one word after "--", so the command line parser cannot read it as an option.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { chainKeys, isKnownChain } from "../chains.js";
import { COMMANDS } from "../commands.js";
import { reasonFor } from "../coverage/chains.js";
import { Refused, UsageError, refusalsOf, unknownOutcome } from "../errors.js";
import { grantProblem, moduleState } from "../grants.js";
import { HELD_ENV, PREVIEW_ENV } from "../facts.js";
import { USAGE_HINT, machineMode } from "../machine.js";
import { COMMAND_MODULES, KIT_MODULES, modulesFor } from "../modules.js";
import { argsInPractice, inPractice } from "../practice/suggest.js";
import { keyMaterial } from "../research/typed.js";
import { paths } from "../store.js";
import { VERSION } from "../version.js";
import { ACTION_TOOLS } from "./actions.js";
import { MCP_STATUS_TOOL, STATUS_TOOL, TOOLS, WORD } from "./tools.js";

const ENTRY = fileURLToPath(new URL("../../bin/sato-agent.js", import.meta.url));
/** More than any answer of these commands; a longer one is not passed on in part. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** Runs at one time. Each is a process of its own. */
const MAX_RUNS = 8;

const NOTHING = "Nothing was signed or sent.";
const agent = (action, message) => ({ by: "agent", action, args: null, message });
const FIX = agent("fix_input", "Nothing ran. Read the tool's input schema, then correct the input.");

// ---------- the input ----------

const DASH_FIRST = /^[\s\p{Z}\p{Cc}\p{Cf}]*[\p{Pd}\u2212]/u; // the dashes src/dry-run.js reads as one, also behind something that cannot be seen
const CONTROL = /[^\P{Cc}\t\n\r]/u;
/** A published file's checksum, as an install command names it. It has the length of a key and is none. */
const CHECKSUM = /sha(?:256:[0-9a-f]{64}(?![0-9a-z])|(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2})/gi;
const PHRASE_WORDS = 12;

/** Why `value` does not match `schema`, as the end of a sentence, or null. The keywords src/mcp/tools.js uses; test/mcp.test.js compares it with the SDK's own validator. */
function mismatch(value, schema) {
  if (schema.type === "integer") {
    if (!Number.isInteger(value)) return "must be a whole number, without quotes";
    if (value < schema.minimum || value > schema.maximum) return `must be from ${schema.minimum} to ${schema.maximum}`;
    return null;
  }
  if (schema.type === "boolean") return typeof value === "boolean" ? null : "must be true or false, without quotes";
  if (typeof value !== "string") return "must be text";
  if (schema.enum && !schema.enum.includes(value)) return `must be one of: ${schema.enum.join(", ")}`;
  const length = [...value].length;
  if (length < (schema.minLength ?? 0)) return "is empty";
  if (length > (schema.maxLength ?? Infinity)) return `is longer than ${schema.maxLength} characters`;
  if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) return "is not written the way its description says";
  return null;
}

/** Twelve or more words of the recovery phrase word list in a row. */
async function hasPhrase(value) {
  const words = value.normalize("NFKC").toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < PHRASE_WORDS) return false;
  const { english } = await import("viem/accounts");
  const known = new Set(english);
  let run = 0;
  for (const w of words) if ((run = known.has(w) ? run + 1 : 0) >= PHRASE_WORDS) return true;
  return false;
}

/**
 * What is wrong with a tool's input, as a sentence, or null. A value, and the name of a field the tool does not have, are never repeated:
 * they could be something that should not be on a screen.
 */
export async function inputProblem(tool, input) {
  const { properties, required } = tool.inputSchema;
  const names = Object.keys(properties);
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "the input must be an object";
  if (Object.keys(input).some((k) => !Object.hasOwn(properties, k))) return names.length ? `the input has a field this tool does not take. It takes: ${names.join(", ")}` : "this tool takes no input";
  const missing = required.filter((k) => !Object.hasOwn(input, k));
  if (missing.length) return `still needed: ${missing.join(", ")}`;
  for (const [name, value] of Object.entries(input)) {
    const why = mismatch(value, properties[name]);
    if (why) return `\`${name}\` ${why}`;
    if (typeof value !== "string") continue;
    if (!value.trim()) return `\`${name}\` is empty`;
    if (DASH_FIRST.test(value)) return `\`${name}\` starts with a dash, so it could be read as an option`;
    if (CONTROL.test(value)) return `\`${name}\` has a control character in it`;
    const material = keyMaterial(value.replace(CHECKSUM, " checksum ")); // "parts" is what any sentence has; hasPhrase looks closer
    if (material === "key") return `\`${name}\` has something in it with the shape of a private key or a transaction hash. It was not sent anywhere`;
    // Some characters stand for many ("\uFDFA" for 18). Over its limit keyMaterial does not look for a key, so that is not let through.
    if (material === "long") return `\`${name}\` has characters that each stand for several others, and is too long to check once they are written out. Write it in plain letters. It was not sent anywhere`;
    if (await hasPhrase(value)) return `\`${name}\` has twelve or more words in a row that a recovery phrase is made of. It was not sent anywhere`;
  }
  return tool.check?.(input) ?? null;
}

/** The command line for a tool's input: the tool's own words, then options as one argument each, then the caller's word after "--". */
export function commandLine(tool, input) {
  const options = [];
  const words = [];
  for (const [name, option] of Object.entries(tool.options)) {
    if (!Object.hasOwn(input, name)) continue;
    if (option === WORD) words.push(String(input[name]));
    // A yes-or-no option takes no value: it is given, or left out.
    else if (typeof input[name] === "boolean") {
      if (input[name]) options.push(`--${option}`);
    } else options.push(`--${option}=${input[name]}`);
  }
  return [...tool.command, "--json", ...(tool.fixed ?? []), ...options, ...(words.length ? ["--", ...words] : [])];
}

// ---------- the tools ----------

/**
 * The top-level `ok` and `error` that src/machine.js adds to a command typed wrong are for a caller of the command line, and their hint
 * names an option. A tool host types no options and reads `sato_agent`, so they are taken off. A command's own `ok` and `error` stay.
 */
function withoutCommandLineFields(document) {
  if (document.error?.hint === USAGE_HINT) {
    delete document.ok;
    delete document.error;
  }
  return document;
}

/** `sato-agent mcp --practice`, or a practice folder: what this server writes itself says so, as the commands it runs do. */
const practising = () => process.env.SATO_AGENT_PRACTICE === "1";
/** The kit's document, for an answer this server makes itself. */
const ownDocument = (words, write) => machineMode({ words, version: VERSION, write, practice: practising() });

/** The dry run that runs nothing: no price was read, so it is null, never 0. */
function noRequest(tool) {
  let text = "";
  const m = ownDocument(tool.command, (t) => (text += t));
  m.set({ dry_run: true, request_made: false, price_usd: null });
  m.finish(0);
  return JSON.parse(text);
}

/** A failure of this server's own, in the kit's own document. `next` takes the place of the step the command line would name. */
function failure(words, err, { code, fields = {}, next } = {}) {
  let text = "";
  const m = ownDocument(words, (t) => (text += t));
  m.fail(err, { text: err.message, code, extra: fields });
  const document = JSON.parse(text);
  if (next) document.sato_agent.next = next;
  return withoutCommandLineFields(document);
}

const SELF = Object.freeze(["mcp"]);
const wrongInput = (tool, why) => failure(tool.command ?? SELF, new UsageError(`${tool.name}: ${why}`), { next: FIX });
const refused = (tool, err) => failure(tool.command, err, { fields: { refused: refusalsOf(err) } });

/**
 * An action asked for on a chain the kit knows and does not support it on: the refusal, with the reason from the coverage matrix, or
 * null. A value that is no chain of the kit is left to the schema, so nothing a caller typed is repeated.
 */
function notCovered(tool, input) {
  for (const [field, capability] of Object.entries(tool.coverage ?? {})) {
    const value = input?.[field];
    const why = isKnownChain(value) ? reasonFor(value, capability) : null;
    if (why) return new Refused([{ rule: "chain_no_feature", limit: chainKeys().filter((k) => reasonFor(k, capability) === null), observed: value, message: `${why}. Nothing ran.` }]);
  }
  return null;
}

/**
 * Whether the action tools are there: "on" unless the owner turned them off (`mcp actions off`), "off" when they did, and "unknown" when
 * the owner's choice cannot be told, because the limits file does not match its seal or is gone from a folder that has a record. Only
 * "on" offers them. It reads the owner's files and changes none: a new folder stays empty and an older one is not sealed by asking.
 */
export async function actionsState() {
  try {
    if (![paths.policy(), paths.integrity(), paths.ledger()].some((p) => fs.existsSync(p))) return "on"; // nobody chose anything here yet
    const [{ loadPolicy, mcpActionsOn }, { peekSeal }] = await Promise.all([import("../policy.js"), import("../integrity.js")]); // only when asked: starting the server loads none of it
    const { problems } = peekSeal();
    const policy = loadPolicy({ unverified: true });
    if (problems.some((p) => p.rule === "policy_tampered") || (policy === null && problems.length)) return "unknown";
    return mcpActionsOn(policy) ? "on" : "off";
  } catch {
    return "unknown";
  }
}

const noActions = (rule, message) => new Refused([{ rule, limit: null, observed: null, message }]);
/** Why there is no action tool now, or null when there is. */
async function actionsProblem(readOnly) {
  if (readOnly) return noActions("mcp_actions_read_only", "this server was started with --read-only, so it has no action tools. Nothing ran.");
  const state = await actionsState();
  if (state === "on") return null;
  if (state === "off") return noActions("mcp_actions_off", "the owner turned the MCP action tools off in this folder, so nothing ran. Only the owner turns them on again, on the command line (`sato-agent mcp actions on`).");
  return noActions("mcp_actions_unknown", "whether the owner wants the MCP action tools cannot be told: the limits file is missing, damaged or was changed outside the kit. Nothing ran. Tell the owner; `sato-agent status` says what is wrong.");
}

/** A pay whose method can act on the server: its dry run sends no request, so no price is read. */
const unpriced = (tool, terms) => tool.name === "pay" && (terms.method ?? "GET") !== "GET";

/** What a dry run asked of another computer, said with its result. In practice no quote leaves and no address is sent. */
function dryNote(tool) {
  const quoted = !practising() && (tool.name === "swap" || tool.name === "bridge");
  if (quoted) return "Nothing was signed or sent. To price it, a quote request was made to Sato Hub, and it carries this wallet's address.";
  if (tool.name === "pay") return "Nothing was signed or paid. One unpaid request was sent to the address to read its price.";
  if (tool.name === "giftcard_buy") return "Nothing was signed or paid and no invoice was made. The store's invoice sets the USDC price when you execute; it is checked against the owner's limits, and against max_price when you give one, before anything is paid.";
  return "Nothing was signed or sent.";
}

const UNFINISHED = "Whether anything was signed or sent is not known. Do NOT do it again under another job_id: look it up with the `job` tool (or `jobs`) first.";

/** `tools` and the limits are for tests: they cannot be set from outside this process. */
export function createInvoker({ tools = [...TOOLS, ...ACTION_TOOLS], readOnly = false, entry = ENTRY, timeoutMs = null, maxBytes = MAX_ANSWER_BYTES, maxRuns = MAX_RUNS } = {}) {
  const running = new Set();
  let stopped = false;
  /** The one rule for "is this tool there now", read from the owner's files each time: what is listed, described and run all go by it. */
  const problemOf = async (tool) => {
    const off = tool.action ? await actionsProblem(readOnly) : null;
    if (off) return off;
    return tool.command ? grantProblem(modulesFor(tool.command), { look: true }) : null;
  };
  async function offered() {
    const out = [];
    for (const tool of tools) if (!(await problemOf(tool))) out.push(tool);
    return out;
  }

  /**
   * One run of the kit. Always resolves, with the command's own document or with one that says why there is none. `spends`: the run can
   * sign. It is then never killed (not by the client leaving, a cancel or the time limit: a half-done spend is worse than a slow one),
   * and an answer that does not arrive says that the outcome is not known, never that nothing was sent.
   */
  const run = (tool, input, signal, { spends = false, env = {} } = {}) =>
    new Promise((resolve) => {
      const fail = (code, message, next) => resolve(failure(tool.command, Object.assign(new Error(`${message} ${NOTHING}`), { code }), { next }));
      const lost = (code, message) => resolve(failure(tool.command, unknownOutcome(Object.assign(new Error(`${message} ${UNFINISHED}`), { code })), { next: agent("check_outcome", UNFINISHED) }));
      if (stopped || signal?.aborted) return fail("cancelled", "The call was cancelled before it ran.");
      if (running.size >= maxRuns) return fail("busy", `${maxRuns} calls are running already.`, agent("run_again_later", "Nothing ran. Wait for a call to end, then ask again."));
      const limit = timeoutMs ?? tool.timeoutMs;
      let cancelled = false;
      let timer = null;
      const child = execFile(process.execPath, [entry, ...commandLine(tool, input)], { timeout: spends ? 0 : limit, killSignal: "SIGKILL", maxBuffer: spends ? MAX_ANSWER_BYTES * 4 : maxBytes, windowsHide: true, env: { ...process.env, SATO_AGENT_MCP: "1", [PREVIEW_ENV]: "", [HELD_ENV]: "", ...env } }, (err, stdout) => {
        running.delete(run_);
        clearTimeout(timer);
        signal?.removeEventListener("abort", run_.kill);
        if (cancelled) return fail("cancelled", "The call was cancelled.");
        if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return spends ? lost("answer_too_large", "The answer was too large to read.") : fail("answer_too_large", "The answer was larger than this server passes on, so none of it is shown.", agent("ask_for_less", "Ask for less, for example one venue or one chain."));
        if (err?.killed) return spends ? lost("timeout", "The command was ended before it answered.") : fail("timeout", `There was no answer within ${Math.round(limit / 1000)} s.`);
        const document = documentOf(stdout, tool);
        if (document) return resolve(document);
        // Its standard error is not shown: only the document has been through the kit's own cleaning.
        if (spends) return lost("no_result", "The command ended without a result.");
        fail("no_result", "The command ended without a result.");
      });
      const run_ = {
        kill: () => {
          if (spends) return; // it finishes on its own; the job record says what it did
          cancelled = true;
          child.kill("SIGKILL");
        },
      };
      running.add(run_);
      signal?.addEventListener("abort", run_.kill, { once: true });
      if (spends) timer = setTimeout(() => lost("timeout", `The command has not finished after ${Math.round(limit / 1000)} s. It is still running.`), limit);
      // The command reads no standard input; closed, so nothing can wait for it.
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    });

  /** An action tool: the dry run that shows the plan and names the job, or the run that acts. */
  async function act(tool, input, signal) {
    // max_price is no part of the job's terms: it can only refuse, and may be tightened between the dry run and the execution.
    const { dry_run: dry = true, job_id: given, max_price: maxPrice, ...terms } = input;
    const { plan, jobId } = tool.action;
    const owner = (document) => needsOwner(document, tool, terms);
    if (plan === null) return owner(await run(tool, terms, signal, { spends: true }));
    // Loaded at the first action call, not when the server starts: it reads the wallet's records (src/preview.js).
    const { digestOf, isPreviewId, newPreviewId, readPreview, startPreview } = await import("../preview.js");
    const same = digestOf([tool.name, Object.keys(terms).sort().map((k) => [k, terms[k]])]);
    const withFlags = (...flags) => ({ ...tool, fixed: [...tool.fixed, ...flags] });
    // The lowest of the ceilings that apply: this server's own, the preview's and this call's.
    const capEnv = (...caps) => {
      const set = [process.env.SATO_AGENT_MAX_PRICE_USD, ...caps].filter((c) => c !== undefined && c !== null);
      return set.length ? { SATO_AGENT_MAX_PRICE_USD: set.reduce((a, b) => (Number(b) < Number(a) ? b : a)) } : {};
    };
    if (!dry) {
      if (given === undefined) return wrongInput(tool, "`job_id` is needed when `dry_run` is false. Call with `dry_run` true first, or give your own job_id. Nothing ran");
      // A preview is a file under its job id (src/preview.js): it outlives this server, and another server on the folder reads it.
      const shown = readPreview(given);
      if (shown && !shown.unreadable && shown.input !== same) return refused(tool, new Refused([{ rule: "job_conflict", limit: null, observed: given, message: "this job_id was shown for other terms. Nothing ran. Make a new dry run for the new terms." }]));
      const cap = shown?.max_price ?? maxPrice;
      if (unpriced(tool, terms) && cap === undefined) return refused(tool, new Refused([{ rule: "max_price_required", limit: null, observed: null, message: "the price of a POST is not known before it is sent, so `max_price` is needed with `dry_run` false: the most this call may pay, in dollars. Nothing ran." }]));
      // The run compares what it would sign with the preview before it reserves. An id a preview made with no record left is
      // refused there; a job already on record is given back first.
      const env = { ...capEnv(shown?.max_price, maxPrice), ...(shown || isPreviewId(given) ? { [PREVIEW_ENV]: given } : {}) };
      const done = await run(jobId ? withFlags(`--job-id=${given}`) : tool, terms, signal, { spends: true, env });
      return { ...owner(done), mcp: { dry_run: false, job_id: given } };
    }
    const id = given ?? newPreviewId();
    const expiresAt = startPreview({ jobId: id, tool: tool.name, input: same, maxPrice, terms: !unpriced(tool, terms) });
    const planFor = (note) => ({ dry_run: true, job_id: id, expires_at: expiresAt, request: terms, note, to_do_it: `Call \`${tool.name}\` with the same arguments, dry_run: false and this job_id${unpriced(tool, terms) && maxPrice === undefined ? ", and max_price" : ""}, before expires_at. It is refused if the terms have become worse than these.` });
    // Nothing is run for it: even an empty POST is a request the server may act on.
    if (unpriced(tool, terms)) return { ...noRequest(tool), mcp: planFor("Nothing was signed or sent, and no request was made: the price is unknown until you execute. The owner's limits are checked against it then, before anything is paid.") };
    const document = await run(withFlags("--dry-run", ...(tool.command.join(" ") === "exchange order" ? [`--job-id=${id}`] : [])), terms, signal, { env: { ...capEnv(maxPrice), [PREVIEW_ENV]: id } });
    if (!document.sato_agent.ok) return owner(document);
    return { ...document, mcp: planFor(dryNote(tool)) };
  }

  return {
    offered,
    /** Runs one tool. Returns the kit's document; `sato_agent.ok` says whether it is an answer. Nothing of an unknown name is repeated. */
    async call(name, input, { signal } = {}) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) return failure(SELF, new UsageError("this server has no tool with that name. Nothing ran"), { code: "unknown_tool", next: agent("list_tools", `Ask for the list of tools, or call ${STATUS_TOOL}. What is not there is not offered; do not look for another way to do it.`) });
      const problem = await problemOf(tool);
      if (problem) return refused(tool, problem);
      const uncovered = notCovered(tool, input);
      if (uncovered) return refused(tool, uncovered);
      const why = await inputProblem(tool, input ?? {});
      if (why) return wrongInput(tool, why);
      if (tool.action) return act(tool, input ?? {}, signal);
      if (tool.command) return run(tool, input ?? {}, signal);
      return tool.name === MCP_STATUS_TOOL ? actionStatus(await offered(), readOnly) : status(tools, await offered());
    },
    /** The client left: ends every run and starts no other. */
    stop() {
      stopped = true;
      for (const r of running) r.kill();
    },
  };
}

/** Something with the shape of a private key: 64 hex characters, or 64 bytes in base58 or base64. A transaction hash has it too. */
const KEY_SHAPED = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])|[A-Za-z0-9+/]{86}==/gi;
/** The fields that hold the words of a failure: `message`, `error`, `sato_hub_check_error`. */
const FAILURE_WORDS = /^message$|error$/;

/** A plain value with `f` over every string in it; `f` is also given the name of the field the string is in. */
function mapText(value, f, name = "") {
  if (typeof value === "string") return f(value, name);
  if (Array.isArray(value)) return value.map((v) => mapText(v, f, name));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapText(v, f, k)]));
  return value;
}

/**
 * A document without anything key-shaped in the words of a failure, however deep they are: a check that went well can hold a build that
 * could not be read. The kit has already taken out what was typed; this is for the words of someone else's server, which an error can
 * repeat. The evidence beside them (a build's checksum, for one) stays as it is.
 */
const withoutKeys = (document) => mapText(document, (text, name) => (FAILURE_WORDS.test(name) ? text.replace(KEY_SHAPED, "[left out]") : text));

const AN_OPTION = /(?<![\w-])--[a-z][a-z-]*/g;
/**
 * The command would not take an input that fits the schema (a token it does not know, two chains that are the same). It speaks of its
 * options, which a host cannot type: each is given the name of the tool's own field. A sentence with an option this tool does not have is
 * not passed on. The code stays the kit's.
 */
function forHost(document, tool) {
  const fields = new Map(Object.entries(tool.options).filter(([, option]) => option !== WORD).map(([field, option]) => [`--${option}`, field]));
  const plain = mapText(document, (text, name) => {
    const said = text.replace(AN_OPTION, (option) => (!fields.has(option) ? option : FAILURE_WORDS.test(name) ? `\`${fields.get(option)}\`` : fields.get(option)));
    return FAILURE_WORDS.test(name) && said.search(AN_OPTION) !== -1 ? "The command does not take this input." : said;
  });
  plain.sato_agent.next = FIX;
  return plain;
}

/** The command's document, or null when what was printed is not one of this command's. */
function documentOf(stdout, tool) {
  try {
    const d = JSON.parse(stdout);
    if (typeof d?.sato_agent?.ok !== "boolean" || d.sato_agent.command !== tool.command.join(" ")) return null;
    const document = withoutCommandLineFields(withoutKeys(d));
    return d.sato_agent.result === "usage_error" ? forHost(document, tool) : document;
  } catch {
    return null;
  }
}

/**
 * kit_status: the version, the owner's stop, the modules and what is not here. It opens the policy and its seal, as `help` does, and
 * the two places a stop is kept (src/stop.js), and nothing else.
 */
async function status(tools, now) {
  const { stopShown } = await import("../stop.js");
  const stop = stopShown();
  const { chosen, waiting, unreadable } = await moduleState({ look: true });
  // An action tool counts only while it is offered: otherwise this answer reads as on a server that only looks things up.
  const acts = now.some((t) => t.action);
  const bound = new Set(tools.filter((t) => t.command && (!t.action || now.includes(t))).map((t) => t.command.join(" ")));
  const missing = COMMANDS.filter((c) => !bound.has(c.name) && c.name !== "mcp");
  const group = (test) => missing.filter((c) => test(COMMAND_MODULES[c.name])).map((c) => c.name);
  let text = "";
  const m = ownDocument(SELF, (t) => (text += t));
  m.set({
    kit: { name: "sato-agent", version: VERSION },
    stopped: stop && { ...stop, message: stop.reason === "owner" ? "The kit is stopped in this folder: the command line signs and sends nothing new. This server cannot end that; only the owner does, on the command line." : "The kit cannot tell whether this folder was stopped, so it counts as stopped. Tell the owner." },
    modules: {
      in_force: unreadable ? null : (chosen ?? [...KIT_MODULES]),
      chosen_by_owner: unreadable ? null : chosen !== null,
      waiting,
      unreadable: Boolean(unreadable),
      note: unreadable
        ? "Which modules the owner chose cannot be told: the file that holds the choice, or its seal, is missing, damaged or was changed outside the kit. Tell the owner. Commands that pay, trade or sign are refused until it is settled."
        : chosen === null
          ? "No modules were chosen, so the command line has all of them."
          : null,
      change: { by: "owner", command: "sato-agent policy set --modules <list>", message: "Only the owner runs it, never an AI by itself. It takes effect at once." },
    },
    tools: now.map((t) => t.name),
    tools_refused_now: tools.filter((t) => !now.includes(t) && (acts || !t.action)).map((t) => t.name),
    not_offered: {
      message: acts
        ? "This server looks things up, and acts with its action tools inside the owner's limits. It has no tool for these commands of the kit."
        : "This server only looks things up. It has no tool for these commands of the kit, and choosing more modules adds none here: it changes what the command line may run.",
      by_module: Object.fromEntries(KIT_MODULES.map((k) => [k, group((v) => v === k)]).filter(([, names]) => names.length)),
      always_on_the_command_line: group((v) => !KIT_MODULES.includes(v)),
    },
  });
  m.finish(0);
  return JSON.parse(text);
}

/** One word of a command line, as a shell reads it back unchanged. */
const shellWord = (w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`);

/** The command the owner runs to look at the same request and approve it there. It holds no code: the command prints one, to them. */
const ownersCommand = (tool, terms, practice) => ["sato-agent", ...argsInPractice(commandLine(tool, terms).filter((w) => w !== "--json"), practice)].map(shellWord).join(" ");

const HOW_TO_AUTOMATE = "To stop being asked, the owner can choose `sato-agent policy set --approval auto` (every spend), `--purchases auto` (purchases) or `--trade-warnings auto` (trades with a warning).";

/**
 * A wait for the owner, which is no failure: what is asked and how much (`needs_approval`), and the owner's step. The kit's own words name
 * a code, which a model is never to ask for or pass on, so the next step is written here.
 */
function needsOwner(document, tool, terms) {
  if (document.sato_agent.result !== "needs_approval" || document.needs_approval?.signer) return document;
  // This is written after the document is finished, so a practice run's --practice is put in here (src/practice/suggest.js). The
  // owner's command takes it as a word, before it is quoted: a value that holds the same letters stays as it was.
  const practice = document.practice === true || undefined;
  document.needs_approval = { ...document.needs_approval, owner_command: ownersCommand(tool, terms, practice) };
  document.sato_agent.next = {
    by: "owner",
    action: "approve_or_decline",
    args: null,
    message: inPractice(`This waits for the owner's yes; nothing was spent and nothing failed. Tell the owner what is asked and how much (\`needs_approval\`). To approve it they run \`needs_approval.owner_command\` themselves, on this agent's computer: running it is their yes, and where the command line asks too it shows them how to confirm. Once they have, do not call this tool for it again. ${HOW_TO_AUTOMATE} Do not ask them for a code, and do not try another way.`, practice, true),
  };
  return document;
}

/**
 * mcp_status: whether the action tools are on, the modules, the wallet that signs for each key family with its address, and each limit
 * with what is left of it. It reads the owner's files and signs nothing; no key is opened. What cannot be told is null, never 0.
 */
async function actionStatus(now, readOnly) {
  const read = async (f) => {
    try {
      return await f();
    } catch {
      return null;
    }
  };
  const { chosenSigner } = await import("../wallet-choice.js");
  const { sealedWallet } = await import("../integrity.js");
  const { spentLast24h } = await import("../ledger.js");
  const wallet = await read(() => sealedWallet());
  const { loadPolicy, mcpAsks, perpsOn } = await import("../policy.js");
  const policy = await read(() => loadPolicy() ?? {}); // {} = the owner set none; null = they could not be read
  const state = await actionsState();
  const { chosen, unreadable } = await moduleState({ look: true });
  const signers = {};
  for (const [family, own] of [["evm", wallet?.evm], ["svm", wallet?.solana]]) {
    const c = await read(() => chosenSigner(family));
    signers[family] = c ? { signer: c.id, chosen: c.from, address: c.id === "local" ? (own ?? null) : c.address, problem: c.problem ?? null } : null;
  }
  const spent = await read(() => spentLast24h());
  const used = spent?.usd ?? null;
  const left = typeof used === "number" && typeof policy?.max_usd_per_day === "number" ? Math.max(0, Math.round((policy.max_usd_per_day - used) * 1e6) / 1e6) : null;
  let text = "";
  const m = ownDocument(SELF, (t) => (text += t));
  m.set({
    actions: {
      on: state === "unknown" ? null : state === "on",
      read_only_server: readOnly,
      tools: now.filter((t) => t.action).map((t) => t.name),
      change: "On unless the owner turns them off. Only the owner: `sato-agent mcp actions on|off`.",
    },
    modules: unreadable ? null : (chosen ?? [...KIT_MODULES]),
    signers,
    limits: policy
      ? {
          max_usd_per_tx: policy.max_usd_per_tx,
          max_usd_per_day: policy.max_usd_per_day,
          used_usd_24h: used,
          unpriced_24h: spent?.unpriced_spends ?? null, // spends with no known price: used_usd_24h does not count them
          left_usd_24h: left,
          chains: policy.chains ?? null,
          approval: mcpAsks(policy) ? "ask" : (policy.approval ?? "auto"),
          purchase_approval: policy.purchase_approval ?? "ask",
          trade_warnings: policy.trade_warnings ?? "ask",
          max_slippage_bps: policy.max_slippage_bps ?? null,
          max_trades_per_day: policy.max_trades_per_day ?? null,
          perps: perpsOn(policy) ? "on" : "off",
          max_perp_notional_per_order: policy.max_perp_notional_per_order ?? null,
          max_perp_notional_per_day: policy.max_perp_notional_per_day ?? null,
          note: "Limits are optional: one that is null was not set by the owner and does not hold a spend back, and null chains means every chain. approval is for these tools: \"ask\", also when the owner never chose, means every spend waits for their yes, and \"auto\" that a spend inside the limits goes ahead; purchases ask unless purchase_approval is \"auto\". Exchange orders go by the owner's `exchange enable`. Exchange limits are in `sato-agent exchange limits`.",
        }
      : null,
  });
  m.finish(0);
  return JSON.parse(text);
}
