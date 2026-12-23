// The operating system's keychain, through the tool it ships: `security` on macOS, `secret-tool` (libsecret) on Linux.
// The tool is run with an argument list, never through a shell, and a key is only ever written to its standard input, so it is
// not in the process list. Nothing the tool prints goes into an error: it can be the key.

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { PlainError } from "../errors.js";

export const SERVICE = "sato-agent";
const TIMEOUT_MS = 20_000; // a locked keychain can wait for a password that nobody types
const NOT_FOUND = 44; // `security` when there is no such item

/** The store the wallet's keys are in could not be used. Its message is plain and holds no key. */
export class KeystoreError extends PlainError {}

// The only places the tool is taken from. PATH is never searched: a program of the same name in a folder someone can write to
// would be handed the keys.
const PINNED = { darwin: ["/usr/bin/security"], linux: ["/usr/bin/secret-tool", "/bin/secret-tool"] };
// Tests only: test/approval-preload.js sets this global to a stand-in. Nothing in the kit sets it, and no environment variable does.
const TEST_TOOL = Symbol.for("sato-agent.test.keychain-tool");

const isProgram = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The keychain tool of this computer, as `{ name, path }`, or null. */
export function keychainTool({ platform = process.platform } = {}) {
  const standIn = globalThis[TEST_TOOL];
  const file = (standIn === undefined ? (PINNED[platform] ?? []) : [standIn]).find(isProgram);
  return file ? { name: basename(file) === "security" ? "security" : "secret-tool", path: file } : null;
}

const NO_KEYCHAIN_TOOL = "This computer has no keychain tool the kit uses (`security` on macOS, `secret-tool` on Linux).";

function need() {
  const tool = keychainTool();
  if (!tool) throw new KeystoreError(NO_KEYCHAIN_TOOL);
  return tool;
}

function run(tool, args, input) {
  const r = spawnSync(tool.path, args, { input, encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true });
  const how = r.error?.code === "ETIMEDOUT" ? "did not answer in time" : r.error ? "could not be run" : r.status !== 0 ? `ended with exit ${r.status ?? r.signal}` : null;
  // Whether it printed why, never what: that text is not kept.
  return { how, status: r.status, stdout: r.stdout ?? "", complained: Boolean(r.stderr?.trim()) };
}

const failed = (tool, what, how) => new KeystoreError(`The keychain could not ${what} (\`${tool.name}\` ${how}). It may be locked, or this session may have no access to it.`);

const notThere = (tool) => (tool.name === "security" ? NOT_FOUND : 1);
// `secret-tool` ends with exit 1 both when there is no entry and when the keyring cannot be reached; only the second prints why.
const absent = (tool, r) => r.status === notThere(tool) && !(tool.name === "secret-tool" && r.complained);
const store = (tool, account, value) =>
  tool.name === "security"
    ? run(tool, ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -w ${value}\n`)
    : run(tool, ["store", "--label", "sato-agent wallet", "service", SERVICE, "account", account], value);
const find = (tool, account) => run(tool, tool.name === "security" ? ["find-generic-password", "-s", SERVICE, "-a", account, "-w"] : ["lookup", "service", SERVICE, "account", account]);
const drop = (tool, account) => run(tool, tool.name === "security" ? ["delete-generic-password", "-s", SERVICE, "-a", account] : ["clear", "service", SERVICE, "account", account]);
const valueOf = (r) => r.stdout.replace(/\r?\n$/, "");

/** Store `value` (printable, without spaces or quotes) under `account`, replacing what is there. */
export function put(account, value) {
  const tool = need();
  if (!/^[A-Za-z0-9+/=:_-]+$/.test(account) || !/^[A-Za-z0-9+/=]+$/.test(value)) throw new KeystoreError("Not a value the keychain can be given.");
  const r = store(tool, account, value);
  if (r.how) throw failed(tool, "store the entry", r.how);
  // `security -i` can end with exit 0 after a command that failed, so what was stored is read back.
  if (get(account) !== value) throw failed(tool, "store the entry", "did not give back what it was given");
}

/** What is stored under `account`, or null when the tool says there is no such entry. */
export function get(account) {
  const tool = need();
  const r = find(tool, account);
  if (absent(tool, r)) return null;
  if (r.how) throw failed(tool, "be read", r.how);
  return valueOf(r) || null;
}

export function remove(account) {
  const tool = need();
  const r = drop(tool, account);
  if (r.how && get(account) !== null) throw failed(tool, "remove the entry", r.how);
}

/**
 * Write, read back and delete a throwaway entry, holding the tool to the exit codes this file expects: `{ ok, reason }`. The
 * reason names the step and the exit code, never anything the tool printed.
 */
export function selfTest() {
  const tool = keychainTool();
  if (!tool) return { ok: false, reason: NO_KEYCHAIN_TOOL };
  const account = `selftest:${randomBytes(8).toString("hex")}`;
  const value = randomBytes(24).toString("base64");
  const none = notThere(tool);
  const differs = (step, r, expected) => ({ ok: false, reason: `The keychain self-test failed at ${step}: \`${tool.name}\` ${r.how ?? `ended with exit ${r.status}`}, expected ${expected}.` });
  let r = find(tool, account);
  if (!absent(tool, r)) return differs("looking up an entry that is not there", r, `exit ${none}`);
  let done = false;
  try {
    r = store(tool, account, value);
    if (r.how) return differs("storing a test entry", r, "exit 0");
    r = find(tool, account);
    if (r.how || valueOf(r) !== value) return differs("reading the test entry back", r, "exit 0 and the value that was stored");
    r = drop(tool, account);
    if (r.how) return differs("removing the test entry", r, "exit 0");
    r = find(tool, account);
    if (!absent(tool, r)) return differs("looking up the removed entry", r, `exit ${none}`);
    done = true;
    return { ok: true, reason: null };
  } finally {
    if (!done) drop(tool, account);
  }
}
