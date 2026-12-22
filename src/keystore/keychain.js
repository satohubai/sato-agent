// The operating system's keychain, through the tool it ships: `security` on macOS, `secret-tool` (libsecret) on Linux.
// The tool is run with an argument list, never through a shell, and a key is only ever written to its standard input, so it is
// not in the process list. Nothing the tool prints goes into an error: it can be the key.

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join } from "node:path";
import { PlainError } from "../errors.js";

export const SERVICE = "sato-agent";
const TIMEOUT_MS = 20_000; // a locked keychain can wait for a password that nobody types
const NOT_FOUND = 44; // `security` when there is no such item

/** The store the wallet's keys are in could not be used. Its message is plain and holds no key. */
export class KeystoreError extends PlainError {}

/** The keychain tool of this computer, as `{ name, path }`, or null. Only absolute PATH entries are looked in. */
export function keychainTool({ platform = process.platform, path = process.env.PATH ?? "" } = {}) {
  const name = platform === "darwin" ? "security" : platform === "linux" ? "secret-tool" : null;
  if (!name) return null;
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      const file = join(dir, name);
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return { name, path: file };
    } catch {
      /* not in this folder */
    }
  }
  return null;
}

function need() {
  const tool = keychainTool();
  if (!tool) throw new KeystoreError("This computer has no keychain tool the kit uses (`security` on macOS, `secret-tool` on Linux).");
  return tool;
}

function run(tool, args, input) {
  const r = spawnSync(tool.path, args, { input, encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true });
  const how = r.error?.code === "ETIMEDOUT" ? "did not answer in time" : r.error ? "could not be run" : r.status !== 0 ? `ended with exit ${r.status ?? r.signal}` : null;
  return { how, status: r.status, stdout: r.stdout ?? "" };
}

const failed = (tool, what, how) => new KeystoreError(`The keychain could not ${what} (\`${tool.name}\` ${how}). It may be locked, or this session may have no access to it.`);

/** Store `value` (printable, without spaces or quotes) under `account`, replacing what is there. */
export function put(account, value) {
  const tool = need();
  if (!/^[A-Za-z0-9+/=:_-]+$/.test(account) || !/^[A-Za-z0-9+/=]+$/.test(value)) throw new KeystoreError("Not a value the keychain can be given.");
  const r =
    tool.name === "security"
      ? run(tool, ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -w ${value}\n`)
      : run(tool, ["store", "--label", "sato-agent wallet", "service", SERVICE, "account", account], value);
  if (r.how) throw failed(tool, "store the entry", r.how);
  // `security -i` can end with exit 0 after a command that failed, so what was stored is read back.
  if (get(account) !== value) throw failed(tool, "store the entry", "did not give back what it was given");
}

/** What is stored under `account`, or null when the tool says there is no such entry. */
export function get(account) {
  const tool = need();
  const r = run(tool, tool.name === "security" ? ["find-generic-password", "-s", SERVICE, "-a", account, "-w"] : ["lookup", "service", SERVICE, "account", account]);
  if (r.status === (tool.name === "security" ? NOT_FOUND : 1)) return null;
  if (r.how) throw failed(tool, "be read", r.how);
  return r.stdout.replace(/\r?\n$/, "") || null;
}

export function remove(account) {
  const tool = need();
  const r = run(tool, tool.name === "security" ? ["delete-generic-password", "-s", SERVICE, "-a", account] : ["clear", "service", SERVICE, "account", account]);
  if (r.how && get(account) !== null) throw failed(tool, "remove the entry", r.how);
}

/** Write, read back and delete a throwaway entry: `{ ok, reason }`. */
export function selfTest() {
  const account = `selftest:${randomBytes(8).toString("hex")}`;
  try {
    put(account, randomBytes(24).toString("base64"));
    remove(account);
    if (get(account) !== null) return { ok: false, reason: "The keychain kept a test entry it was told to remove." };
    return { ok: true, reason: null };
  } catch (err) {
    if (!(err instanceof KeystoreError)) throw err;
    try {
      remove(account);
    } catch {
      /* it may never have been stored */
    }
    return { ok: false, reason: err.message };
  }
}
