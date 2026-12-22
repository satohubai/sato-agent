// `--json`: one document on standard output for every command, errors included.
//
// The document is what the command already printed, plus one field of its own, `sato_agent`: the result word, the exit code, the
// error (src/errors.js errorShape) and ONE next step the agent may take, or that the owner must act. Nothing else is renamed or removed.
//
// The commands hand their fields to `set`; `finish` or `fail` write the document once, at the end, with the exit code the process
// really ends with. A run that ends without either (a crash, an unsettled promise) still gets a document from the exit hook, with the
// result `unknown`. A run that is killed prints nothing: the README says to read that as unknown too.
//
// What never goes in it: a private key, and an owner's one-time approval code (a host that keeps JSON would keep a code that works).
// The wallet's backup and restore do not use the general path at all: only the fields listed in RECOVERY_FIELDS leave them.

import { COMMANDS, findCommand } from "./commands.js";
import { EXIT_CODES, errorShape } from "./errors.js";

export const SCHEMA = 1;

/** All that `backup` and `restore` may say in JSON. Their errors are told on stderr, for the owner. */
const RECOVERY_FIELDS = Object.freeze({
  backup: ["reveal", "keys_in_json", "evm_address", "solana_address", "refused"],
  restore: ["restored", "already", "base", "solana", "paused_until", "refused"],
});

/** A field with one of these names holds a key. No command puts one in its output; if one ever does, the value stays out. */
const KEY_FIELD = /private_?key|secret_?key|mnemonic|seed_?phrase/i;
/** Something that looks like a private key, in a line that quotes what was typed: 64 hex characters, or base58 of 64 bytes. */
const KEY_LIKE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])/gi;

/** Was `--json` typed? Read before the arguments are parsed, so an argument that does not parse is reported in JSON too. */
export function wantsJson(argv) {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((a) => a === "--json" || a.startsWith("--json="));
}

/** Refusals that end by themselves or on a fresh answer: nothing was signed, and the same command may be run again later. */
const RUN_AGAIN = new Set(["plan_expired", "sato_plan_unavailable", "hl_legal_check_unavailable", "check_unavailable", "answer_too_old", "answer_dated_ahead"]);
/** This agent's own folder does not match its seal (src/integrity.js, src/policy.js, src/perps/setup.js). */
const FROZEN = new Set(["wallet_tampered", "wallet_missing", "policy_tampered", "policy_unreadable", "policy_invalid", "ledger_tampered", "ledger_unreadable", "perps_tampered", "repair_first"]);

const agent = (action, args, message) => ({ by: "agent", action, args, message });
const owner = (action, message) => ({ by: "owner", action, args: null, message });

/** The one next step after a refusal. Never a way round it: not another limit, amount, address or command. */
function afterRefusal(refusals) {
  const rules = refusals.map((r) => String(r.rule));
  if (rules.includes("backup_keys_not_in_json")) return owner("show_backup", "Only when the owner asks for the backup: the command in `refused[0].command` prints it as text, for the owner to read.");
  if (rules.some((r) => FROZEN.has(r))) return owner("decide_repair", "The folder does not match its seal. Show the owner every line of `refused` and stop. What happens next is the owner's decision.");
  if (rules.includes("spending_paused")) return owner("wait_or_decide", "Spending is paused. Tell the owner until when (`refused`). It ends by itself; ending it sooner is the owner's decision.");
  if (rules.every((r) => RUN_AGAIN.has(r))) return agent("run_again_later", null, "Nothing was signed. The same command may be run again later.");
  return owner("read_refusal", "Tell the owner what was refused and why (`refused`), then stop. Do not look for another way to do it.");
}

/** The one next step after an unknown outcome: look, never send again. */
function afterUnknown(command, verify) {
  const args = verify ?? command?.verify ?? null;
  const rule = "The outcome is not known. Do not send it again.";
  return args ? agent("check_outcome", [...args, "--json"], `${rule} This command only looks.`) : agent("tell_owner", null, `${rule} Tell the owner what \`sato_agent.error\` says.`);
}

function nextStep({ shape, command, dryRun, fields, verify }) {
  const spends = command?.kind === "spend" && !dryRun;
  if (shape.result === "usage_error") return agent("fix_command", ["help", "--json"], "Nothing ran. Read how the command is written, then correct it.");
  if (shape.result === "refused") return afterRefusal(fields.refused ?? []);
  if (shape.result === "needs_approval") {
    return owner("approve_or_decline", "Show the owner what is asked (`needs_approval`). The one-time code is not in JSON output: the same command without --json prints the request and the code. Only the owner's own yes in chat counts.");
  }
  if (shape.result === "unknown") return afterUnknown(command, verify);
  if (command?.kind === "recovery" || command?.kind === "owner") return owner("read_message", "Show the owner the sentence on stderr. The owner decides what happens next.");
  if (shape.code === "approval_not_accepted") return owner("approve_or_decline", "The approval code was not accepted and nothing was spent. The owner has to be asked again.");
  if (shape.code === "insufficient_funds") return owner("add_funds", "The wallet may be short of funds. `sato_agent.error` names the deposit address.");
  if (spends) return agent("check_outcome", [...(command.verify ?? ["history", "--since", "24h"]), "--json"], "It did not finish. Look at what was recorded before anything else.");
  if (shape.code === "timeout" || shape.code === "unreachable") return agent("run_again_later", null, "Nothing was spent. The same command may be run again later.");
  return agent("tell_owner", null, "Tell the owner what `sato_agent.error` says.");
}

/** Every string in a plain value through `f`; a field named like a key keeps its name and loses its value. */
function mapStrings(value, f, name = "") {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return KEY_FIELD.test(name) ? "[not in JSON output]" : f(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f, name));
  if (value && typeof value === "object") {
    if (typeof value.toJSON === "function") return mapStrings(value.toJSON(), f, name);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, f, k)]));
  }
  return value;
}

/**
 * The machine mode of one run. `write` puts the finished text on standard output. `scrub` takes the owner's shipping address out of an
 * error's text. `words` are the command as typed, `typed` every argument: one that looks like a private key is left out of an error.
 */
export function machineMode({ words = [], version, write, dryRun = false, restore = false, secrets = [], typed = [] }) {
  const command = findCommand(words, { restore });
  const codes = new Set();
  const hide = (code) => {
    if (typeof code === "string" && code.trim().length >= 4) codes.add(code.trim());
  };
  secrets.forEach(hide);
  const typedKeys = typed.flatMap((a) => String(a).match(KEY_LIKE) ?? []);
  let fields = {};
  let note = {};
  let written = false;

  /** Without any approval code this run knows (the one it was given, the one it just asked for). */
  const withoutCodes = (text) => {
    let t = String(text);
    for (const c of codes) t = t.replace(new RegExp(`(?<![0-9A-Za-z])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9A-Za-z])`, "gi"), "[approval code]");
    return t;
  };

  const withoutKeys = (text) => typedKeys.reduce((t, k) => t.replaceAll(k, "[left out]"), text);

  function document(shape, { scrub = (t) => t } = {}) {
    const allowed = command?.kind === "recovery" ? RECOVERY_FIELDS[command.name] : null;
    const own = allowed ? Object.fromEntries(Object.entries(fields).filter(([k]) => allowed.includes(k))) : fields;
    const failed = shape.result !== "ok";
    const secret = command?.kind === "recovery" && shape.exit === 1; // the sentence can name a folder or what was pasted
    const message = secret ? "It stopped before it finished. The sentence for the owner is on stderr." : String(shape.message ?? "");
    const next = failed ? (note.next ?? nextStep({ shape, command, dryRun, fields, verify: note.verify })) : (note.next ?? null);
    const doc = {
      ...mapStrings(own, (s) => withoutCodes(scrub(s))),
      sato_agent: {
        schema: SCHEMA,
        version,
        command: command?.name ?? null,
        ok: !failed,
        result: shape.result,
        exit_code: shape.exit,
        error: failed ? { code: shape.code, message: withoutCodes(withoutKeys(scrub(message))) } : null,
        next: next ? mapStrings(next, withoutCodes) : null,
      },
    };
    return JSON.stringify(doc, null, 2);
  }

  const emit = (shape, options) => {
    if (written) return;
    let text;
    try {
      text = document(shape, options);
    } catch {
      // A field that cannot be written as JSON never costs the caller the result itself.
      fields = {};
      text = document(shape);
    }
    written = true; // set before writing: there is never a second document
    write(`${text}\n`);
  };

  return {
    command,
    hide,
    withoutCodes,
    /**
     * The command's own fields. `note` = { next } after a success; { code, message, verify } when it ends with an exit code other than 0;
     * { unconfirmed: true, code, message, next } when it returned but a step it sent was not confirmed: `unknown`, never `ok`.
     */
    set(obj, more = {}) {
      const plain = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : { data: obj ?? null };
      fields = { ...fields, ...plain };
      note = { ...note, ...more };
    },
    /** The command returned: `exit` is the code the process will end with. */
    finish(exit = 0) {
      if (exit === 0 && note.unconfirmed) return emit({ result: "unknown", exit: 0, code: note.code, message: note.message });
      if (exit === 0) return emit({ result: "ok", exit: 0 });
      const result = { 2: "usage_error", 3: "refused", 4: "unknown", 5: "needs_approval" }[exit] ?? "error";
      emit({ result, exit, code: note.code ?? result, message: note.message ?? EXIT_CODES[exit] ?? "" });
    },
    /** The command threw. `text`: the sentence the CLI prints on stderr. `unsettled`: a spend this run left open in the ledger, in words. */
    fail(err, { text, code, extra = {}, scrub, unsettled = null } = {}) {
      fields = { ...fields, ...extra };
      const shape = errorShape(err, text);
      if (code) shape.code = code;
      // A read has no outcome to lose; a spend that left something open is never told as a plain failure.
      if (shape.result === "unknown" && shape.exit === 1 && (command?.kind === "read" || dryRun)) shape.result = "error";
      if (shape.exit === 1 && unsettled) Object.assign(shape, { result: "unknown", message: `${shape.message}\n${unsettled}` });
      note = { verify: note.verify };
      emit(shape, { scrub });
    },
    /** The process is ending. If nothing was written, say so; returns the exit code to end with. */
    atExit(exit) {
      if (written) return exit;
      const code = exit || 1;
      emit({ result: "unknown", exit: code, code: "no_result", message: "The command ended without a result." });
      return code;
    },
  };
}

/** What `help --json` answers: every command, and what the words and exit codes mean. */
export const helpDocument = (text) => ({
  commands: COMMANDS.map(({ name, kind, exits, summary }) => ({ command: name, kind, json: true, exit_codes: exits, summary })),
  exit_codes: EXIT_CODES,
  text,
});
