// The two ways an extension is reached.
//
// A local server is a program the owner named, started with no shell, in an empty temporary folder, with a temporary HOME and only the
// variables listed here. This is process hygiene, not a sandbox: a program running as the same user can still read that user's files.
//
// A remote server is reached over HTTPS only. No redirect is followed, a private, link-local or loopback address is refused unless the
// owner added it with --allow-local, and the answer's size is capped.

import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns";
import fs from "node:fs";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Transform, pipeline } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { PlainError } from "../errors.js";
import { userAgent } from "../version.js";
import { namesKitFolder } from "./screen.js";

export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

// ---------- local ----------

const live = new Set();
let watching = false;
const killGroup = (pid, signal) => {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch {
    /* gone already */
  }
};
function watchExit() {
  if (watching) return;
  watching = true;
  process.on("exit", () => live.forEach((t) => t.destroy()));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(s, () => {
      live.forEach((t) => t.destroy());
      process.kill(process.pid, s);
    });
  }
}

/** The whole environment a local extension gets. `named` are the owner's variables. */
export function childEnv(dir, named, env = process.env) {
  const path = String(env.PATH ?? "").split(delimiter).filter((p) => p && !namesKitFolder(p)).join(delimiter);
  return {
    ...named,
    PATH: path,
    ...(env.LANG ? { LANG: env.LANG } : {}),
    HOME: dir,
    TMPDIR: dir,
    ...(process.platform === "win32" ? { USERPROFILE: dir, TEMP: dir, TMP: dir, SYSTEMROOT: env.SYSTEMROOT ?? "" } : {}),
  };
}

/** An MCP transport over a program's standard input and output (the SDK's own passes on more of the environment than this one). */
export class IsolatedStdio {
  constructor({ command, args = [], env = {} }) {
    Object.assign(this, { command, args, named: env });
    this.buffer = new ReadBuffer({ maxBufferSize: MAX_MESSAGE_BYTES });
  }

  async start() {
    this.dir = fs.mkdtempSync(join(tmpdir(), "sato-ext-"));
    const homeDir = join(this.dir, "home");
    const work = join(this.dir, "work");
    fs.mkdirSync(homeDir);
    fs.mkdirSync(work);
    watchExit();
    live.add(this);
    await new Promise((resolve, reject) => {
      // Standard error is not read: it is the program's own text and can repeat a variable it was given.
      this.child = spawn(this.command, this.args, { cwd: work, env: childEnv(homeDir, this.named), stdio: ["pipe", "pipe", "ignore"], shell: false, detached: process.platform !== "win32", windowsHide: true });
      this.child.once("spawn", resolve);
      this.child.on("error", (err) => {
        reject(new PlainError(`the extension's program could not be started (${err.code ?? "error"}).`));
        this.onerror?.(err);
      });
      this.child.on("close", () => this.onclose?.());
      this.child.stdin.on("error", (err) => this.onerror?.(err));
      this.child.stdout.on("data", (chunk) => {
        try {
          this.buffer.append(chunk);
          for (;;) {
            const message = this.buffer.readMessage();
            if (message === null) break;
            this.onmessage?.(message);
          }
        } catch {
          this.failure = "the extension's program sent something that is not the protocol, or more than 2 MB at once.";
          this.destroy();
          this.onclose?.();
        }
      });
    });
  }

  async send(message) {
    if (!this.child?.stdin?.writable) throw new PlainError(this.failure ?? "the extension's program is not running.");
    this.child.stdin.write(serializeMessage(message));
  }

  /** Ends the program, everything it started, and the temporary folder. */
  destroy() {
    if (this.child?.pid) killGroup(this.child.pid, "SIGKILL");
    if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
    live.delete(this);
  }

  async close() {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((resolve) => child.once("close", resolve));
      child.stdin?.end();
      await Promise.race([gone, new Promise((r) => setTimeout(r, 500).unref())]);
    }
    this.destroy();
  }
}

// ---------- remote ----------

const blocked = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) blocked.addSubnet(net, bits, "ipv6");

/** Is this address one of this computer, its network, or otherwise not a public one? */
export const isPrivate = (address) => blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

const PRIVATE = "the address is on this computer or a private network, so nothing was sent. The owner can add such a server with --allow-local.";

/** The URL, checked as written: https, no name or password in it, and not a private address written as numbers. */
export function checkUrl(value, { allowLocal = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PlainError("--url is not a web address.");
  }
  if (url.protocol !== "https:") throw new PlainError("--url has to be an https address. Nothing was sent.");
  if (url.username || url.password) throw new PlainError("--url has a name or password in it. Nothing was sent.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowLocal && ((isIP(host) && isPrivate(host)) || /(^|\.)localhost\.?$/i.test(host))) throw new PlainError(PRIVATE);
  return url;
}

/**
 * The addresses the URL's host stands for now, to show the owner before anything is sent there: a name lookup, no connection.
 * [] when it could not be resolved. The check that counts is made again where the connection is.
 */
export async function resolveHost(url, { allowLocal = false, timeoutMs = 5_000 } = {}) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return [host];
  let timer;
  const found = await Promise.race([
    new Promise((resolve) => dnsLookup(host, { all: true }, (err, addresses) => resolve(err ? [] : addresses.map((a) => a.address)))),
    new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs, []))),
  ]);
  clearTimeout(timer);
  if (!allowLocal && found.some(isPrivate)) throw new PlainError(PRIVATE);
  return found;
}

/** The addresses a name stands for are checked where the connection is made, so a second answer cannot differ from the checked one. */
const guardedLookup = (allowLocal, lookup) => (host, options, callback) => {
  lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || (!allowLocal && addresses.some((a) => isPrivate(a.address)))) return callback(Object.assign(new Error(PRIVATE), { code: "EPRIVATE" }));
    return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
};

/** `fetch` for the SDK's HTTP transport. `seen.failure` receives the reason when a request is refused or cut. */
export function guardedFetch(base, { allowLocal = false, timeoutMs = 30_000, maxBytes = MAX_MESSAGE_BYTES, lookup = dnsLookup, seen = {} } = {}) {
  const origin = checkUrl(base, { allowLocal }).origin;
  return async (input, init = {}) => {
    const url = new URL(input);
    const refuse = (message) => {
      seen.failure = message;
      return new PlainError(message);
    };
    // The kit only asks and reads the answer: no stream the server can speak on by itself is opened.
    if ((init.method ?? "GET").toUpperCase() === "GET") return new Response(null, { status: 405 });
    if (url.origin !== origin) throw refuse("a request to another host than the one added was not sent.");
    checkUrl(url.href, { allowLocal });
    const headers = { ...Object.fromEntries(new Headers(init.headers)), "user-agent": userAgent() };
    return new Promise((resolve, reject) => {
      const limit = AbortSignal.timeout(timeoutMs);
      const req = https.request(url, { method: init.method, headers, agent: false, lookup: guardedLookup(allowLocal, lookup), signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.destroy();
          return reject(refuse("the server answered with a redirect, which is not followed. Add the address it points to, if that is the one the owner means."));
        }
        let bytes = 0;
        const counted = new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.byteLength;
            if (bytes > maxBytes) return done(refuse(`the server's answer is larger than ${maxBytes / (1024 * 1024)} MB, so it was not used.`));
            return done(null, chunk);
          },
        });
        pipeline(res, counted, () => {});
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) out.set(name, Array.isArray(value) ? value.join(", ") : value);
        const empty = [204, 205, 304].includes(res.statusCode);
        if (empty) res.resume();
        return resolve(new Response(empty ? null : Readable.toWeb(counted), { status: res.statusCode, headers: out }));
      });
      req.on("error", (err) => {
        reject(refuse(err.code === "EPRIVATE" ? PRIVATE : limit.aborted ? `the server did not answer within ${timeoutMs / 1000} s.` : `the server could not be reached (${err.code ?? "error"}).`));
      });
      req.end(init.body ?? undefined);
    });
  };
}
