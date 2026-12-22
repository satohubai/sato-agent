// What a buyer pays for: the output of one fixed command, the answer of one server on this computer, or one file. Nothing of the
// request reaches a command line or a shell: a command is split into its arguments once, at start, and reads the body on stdin.
// Each run answers { ok: true, body, type } or { ok: false, reason }. A reason is for the seller's ledger, never for the buyer.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { PlainError, UsageError } from "../errors.js";
import { home } from "../store.js";
import { userAgent } from "../version.js";
import { KEY_ENV, isLoopback } from "./facilitator.js";

export const MAX_OUTPUT_BYTES = 1_000_000;
export const MAX_FILE_BYTES = 10_000_000;

const failed = (reason) => ({ ok: false, reason });

const inKitFolder = (path) => {
  let kit = resolve(home());
  try {
    kit = fs.realpathSync(kit);
  } catch {
    /* no folder yet */
  }
  return path === kit || path.startsWith(kit + sep) || path.split(sep).some((part) => part.startsWith(".sato-agent"));
};

/** `--exec "<command>"` as arguments. Quotes group words; there is no shell, so no variable, `~`, pipe or wildcard is expanded. */
export function splitCommand(line) {
  const argv = [];
  let word = null;
  let quote = null;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= "";
    } else if (/\s/.test(ch)) {
      if (word !== null) argv.push(word);
      word = null;
    } else word = (word ?? "") + ch;
  }
  if (quote) throw new UsageError("--exec has a quote that is not closed");
  if (word !== null) argv.push(word);
  if (!argv.length || !argv[0]) throw new UsageError("--exec is empty");
  const own = resolve(home());
  if (argv.some((a) => a.includes(".sato-agent") || a.includes(own))) throw new PlainError("--exec names this agent's own folder, which holds the wallet's keys. It is never sold from.");
  return argv;
}

const textType = (buffer) => {
  try {
    JSON.parse(buffer.toString("utf8"));
    return "application/json";
  } catch {
    return "text/plain; charset=utf-8";
  }
};

/**
 * What a sold command finds in its environment: PATH, LANG, a HOME of its own that is removed after the run, and the variables the
 * owner named with --env. Nothing else of this process's environment, which can hold keys. (Windows also needs SystemRoot.)
 */
function sandboxEnv(names, home, from = process.env) {
  const passed = ["PATH", "LANG", ...(process.platform === "win32" ? ["SystemRoot"] : []), ...names];
  return { ...Object.fromEntries(passed.filter((n) => from[n] !== undefined).map((n) => [n, from[n]])), HOME: home };
}

/** `--env NAME`, checked at start. The facilitator's key never goes to the command: its output is what gets sold. */
export function checkEnvNames(names, from = process.env) {
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,200}$/.test(name)) throw new UsageError("--env takes the name of a variable, not a value: --env NAME");
    if (name === KEY_ENV) throw new PlainError(`--env ${KEY_ENV} is refused: the facilitator's key goes to the facilitator only`);
    if (from[name] === undefined) throw new PlainError(`--env ${name}: that variable is not set here`);
  }
  return names;
}

export function execWork(argv, { env = [] } = {}) {
  const run = ({ body, timeoutMs }) =>
    new Promise((settled) => {
      const group = process.platform !== "win32";
      let own = null;
      const done = (result) => (own ? fs.rm(own, { recursive: true, force: true }, () => settled(result)) : settled(result));
      let child;
      try {
        own = fs.mkdtempSync(join(tmpdir(), "sato-agent-sold-"));
        child = spawn(argv[0], argv.slice(1), { shell: false, detached: group, env: sandboxEnv(env, own), stdio: ["pipe", "pipe", "ignore"] });
      } catch {
        return done(failed("the command could not be started"));
      }
      const chunks = [];
      let size = 0;
      let why = null;
      const kill = (reason) => {
        why ??= reason;
        try {
          if (group) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* gone already */
        }
        child.stdout.destroy();
      };
      const timer = setTimeout(() => kill("the command took too long"), timeoutMs);
      child.stdout.on("data", (d) => {
        size += d.length;
        if (size > MAX_OUTPUT_BYTES) kill("the command printed too much");
        else chunks.push(d);
      });
      child.stdin.on("error", () => {}); // a command that does not read its input
      child.stdout.on("error", () => {});
      child.on("error", () => {
        clearTimeout(timer);
        done(failed("the command could not be started"));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (why) return done(failed(why));
        if (code !== 0) return done(failed(`the command ended with ${code === null ? "a signal" : `code ${code}`}`));
        const out = Buffer.concat(chunks);
        done(out.length ? { ok: true, body: out, type: textType(out) } : failed("the command printed nothing"));
      });
      child.stdin.end(body);
    });
  return { kind: "exec", method: "POST", outputType: "text", mimeType: undefined, run };
}

export function proxyWork(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    throw new UsageError("--proxy is not a URL");
  }
  if (url.protocol !== "http:" || !isLoopback(url.hostname) || url.username || url.password) throw new UsageError("--proxy is a server on this computer: http://127.0.0.1:<port>/path");
  const run = async ({ body, method, query, contentType, timeoutMs }) => {
    const to = new URL(url);
    // A parameter the owner wrote into --proxy stays the owner's: a buyer cannot add to it.
    for (const [k, v] of new URLSearchParams(query)) if (!url.searchParams.has(k)) to.searchParams.append(k, v);
    try {
      // Only the method, the body, its type and the query go on: never the payment headers, cookies or an authorization header.
      const res = await fetch(to, {
        method,
        headers: { "user-agent": userAgent(), ...(contentType ? { "content-type": contentType } : {}) },
        ...(method === "POST" ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 200 || !res.body) return failed(`the server behind --proxy answered ${res.status}`);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) return failed("the server behind --proxy sent too much");
        chunks.push(chunk);
      }
      return { ok: true, body: Buffer.concat(chunks), type: res.headers.get("content-type") ?? "application/octet-stream" };
    } catch {
      return failed("the server behind --proxy did not answer in time");
    }
  };
  return { kind: "proxy", method: "POST", outputType: "text", mimeType: undefined, url, run };
}

const TYPES = { ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".html": "text/html; charset=utf-8", ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg" };

/** The file as it is at the moment of each sale. A link is followed, and what it points to must be outside this agent's folder. */
function readSold(path) {
  let real;
  let stat;
  try {
    real = fs.realpathSync(path);
    stat = fs.statSync(real);
  } catch {
    throw new PlainError("--file: there is no file to read at that path");
  }
  if (inKitFolder(real)) throw new PlainError("--file is inside this agent's own folder, which holds the wallet's keys. It is never sold.");
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) throw new PlainError(`--file must be a file of 1 byte to ${MAX_FILE_BYTES / 1e6} MB`);
  return fs.readFileSync(real);
}

export function fileWork(path) {
  readSold(path); // refused at start, not at the first sale
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const run = async () => {
    try {
      return { ok: true, body: readSold(path), type };
    } catch {
      return failed("the file can no longer be sold");
    }
  };
  return { kind: "file", method: "GET", outputType: type === "application/json" ? "json" : "text", mimeType: type.split(";")[0], run };
}
