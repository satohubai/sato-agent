// One visit to an extension: start or reach the server, read its tool list, call one tool, close. Nothing stays running between runs.
// Everything the server says is someone else's text. It is shown as data, and nothing in it is run or followed.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, isAbsolute } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlainError, Refused } from "../errors.js";
import { clean, cleanBody } from "../text.js";
import { VERSION } from "../version.js";
import { envValueProblem } from "./screen.js";
import { IsolatedStdio, guardedFetch } from "./transport.js";

export const CONNECT_TIMEOUT_MS = 15_000;
export const CALL_TIMEOUT_MS = 30_000;
export const MAX_CONTENT_CHARS = 20_000;
export const MAX_TOOLS = 200;
const MAX_SCHEMA_CHARS = 8000;

const sha = (data) => createHash("sha256").update(data).digest("hex");
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** The same value always gives the same digest, whatever order its keys came in. */
export const digest = (value) => sha(JSON.stringify(sorted(value)));
export const toolDigest = (t) => digest({ name: t.name, title: t.title ?? null, description: t.description ?? null, inputSchema: t.inputSchema ?? null, outputSchema: t.outputSchema ?? null, annotations: t.annotations ?? null });

// ---------- the program's files ----------

/**
 * The sha256 of the program and of every argument (or `--name=` value) that is the full path of a file. What those files load by
 * themselves is not covered.
 */
export function filePins(command, args = []) {
  const pins = {};
  const values = args.flatMap((a) => {
    const after = /^-[^=]*=(.+)$/s.exec(a)?.[1];
    return after ? [a, after] : [a];
  });
  for (const path of [command, ...values]) {
    if (!isAbsolute(path)) continue;
    let stat;
    try {
      stat = fs.statSync(path);
    } catch {
      continue;
    }
    if (stat.isFile()) pins[path] = sha(fs.readFileSync(path));
  }
  return pins;
}

/** The files that are not as they were approved. A file with no approved digest counts, and so does a program with none. */
export function changedFiles(spec) {
  if (spec.kind !== "local") return [];
  const now = filePins(spec.command, spec.args);
  const approved = spec.files ?? {};
  return [...new Set([spec.command, ...Object.keys(approved), ...Object.keys(now)])].filter((path) => !approved[path] || approved[path] !== now[path]);
}

// ---------- programs that run what they are given ----------

/** Programs that start another program named in their arguments. */
const WRAPPERS = /^(env|xargs|nohup|nice|timeout|time|sudo|doas|busybox|open|xcrun|stdbuf|setsid|chroot)$/;
/** Shells and script hosts: what they run is in their arguments, so it has to be a file there, and pinned. */
const HOSTS = /^((ba|z|da|k|c|tc|fi|a)?sh|node(js)?|deno|bun|python[\d.]*|pypy[\d.]*|ruby[\d.]*|perl[\d.]*|php[\d.]*|lua[\d.]*|awk|gawk|osascript|tsx|ts-node|npm|npx|pnpm|yarn|uv|uvx|pipx|cmd|powershell|pwsh)$/;

const isFile = (path) => {
  try {
    return isAbsolute(path) && fs.statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Why this program and these arguments are not taken, or null. A shell or a script host (by its file's name, links followed) is taken
 * only with the full path of a script as its first argument: no option before it, so no code on the command line.
 */
export function launchProblem(command, args = []) {
  const paths = [command];
  try {
    paths.push(fs.realpathSync(command));
  } catch {
    /* there is no such file, which is said elsewhere */
  }
  const names = paths.map((p) => basename(p).toLowerCase().replace(/\.(exe|cmd|bat)$/, ""));
  const wrapper = names.find((n) => WRAPPERS.test(n));
  if (wrapper) return `${wrapper} starts another program from its arguments. Name that program itself as --command`;
  const host = names.find((n) => HOSTS.test(n));
  if (!host) return null;
  let rest = args;
  if ((host === "deno" || host === "bun") && rest[0] === "run") rest = rest.slice(1);
  while (host === "deno" && /^--allow-[a-z]+(=|$)/.test(rest[0] ?? "")) rest = rest.slice(1);
  if (rest[0] !== undefined && isFile(rest[0])) return null;
  return `${host} runs whatever it is given, so give the full path of the script as the first --arg. Options before the script, and code on the command line (-c, -e, --eval, -m), are refused`;
}

// ---------- the connection ----------

/** The values of the variables the owner named, read now from this computer's environment. They are never saved or printed. */
export async function namedEnv(names, env = process.env) {
  const out = {};
  for (const name of names) {
    if (env[name] === undefined) throw new PlainError(`the variable ${name} is not set here. Set it and run the command again.`);
    const why = await envValueProblem(env[name]);
    if (why) throw new PlainError(`the value of ${name} ${why}, so it is not handed to an extension. Nothing was started.`);
    out[name] = env[name];
  }
  return out;
}

/** `text` with the values of the owner's variables taken out, in case a server repeats one. */
const hidden = (text, values) => values.filter((v) => v.length >= 6).reduce((s, v) => s.split(v).join("[left out]"), text);

// ---------- local programs are off unless the owner switches them on ----------

/** A program on this computer is a preview: it is started only when the owner set this in the kit's environment. */
export const LOCAL_SWITCH = "SATO_AGENT_EXT_LOCAL";
/** Said with everything about a local-program extension. */
export const LOCAL_NOTE = "This extension is a program on this computer: it runs with your own access to files and network, and the kit does not isolate it.";
export const localAllowed = (env = process.env) => env[LOCAL_SWITCH] === "1";

/** The refusal for a local program while the switch is off. Nothing was started. */
export const localOff = () =>
  new Refused([
    {
      rule: "ext_local_off",
      limit: `local-program extensions are off unless ${LOCAL_SWITCH}=1`,
      observed: "a program on this computer",
      message: `Local-program extensions are off, so nothing was started or granted. Such a program runs with your own access to files and network, and the kit does not isolate it. The owner can switch this preview on by setting ${LOCAL_SWITCH}=1 in the kit's environment. A server over HTTPS (--url) works without it.`,
    },
  ]);

/**
 * Connect, run `fn(client, listed)` and close. `spec`: { kind: "remote", url, allowLocal } or { kind: "local", command, args, env }.
 * `listed` is the server's whole tool list.
 */
export async function visit(spec, fn, { env = process.env, timeouts = {} } = {}) {
  // Looked at before every start: a local program is started only as it was approved.
  if (spec.kind === "local") {
    if (!localAllowed(env)) throw localOff();
    const why = launchProblem(spec.command, spec.args);
    if (why) throw new PlainError(`${why}. Nothing was started.`);
    const moved = changedFiles(spec);
    if (moved.length) throw new PlainError(`the extension's file is not the one that was approved (${moved.join(", ")}). Nothing was started.`);
  }
  const named = spec.kind === "local" ? await namedEnv(spec.env ?? [], env) : {};
  const values = Object.values(named);
  const seen = {};
  const transport =
    spec.kind === "local"
      ? new IsolatedStdio({ command: spec.command, args: spec.args, env: named })
      : new StreamableHTTPClientTransport(new URL(spec.url), { fetch: guardedFetch(spec.url, { allowLocal: spec.allowLocal, timeoutMs: timeouts.call ?? CALL_TIMEOUT_MS, seen }), reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } });
  // A server's output schema is not compiled: it is someone else's pattern, and the answer is passed on as text anyway.
  const client = new Client({ name: "sato-agent", version: VERSION }, { capabilities: {}, jsonSchemaValidator: { getValidator: () => (data) => ({ valid: true, data, errorMessage: undefined }) } });
  client.onerror = () => {};
  const timeout = timeouts.connect ?? CONNECT_TIMEOUT_MS;
  const fail = (step, err) => {
    if (err instanceof PlainError) return err;
    const why = seen.failure ?? transport.failure ?? hidden(clean(err?.message ?? "no reason", 300), values);
    return new PlainError(`${step}: ${why}`);
  };
  try {
    try {
      await client.connect(transport, { timeout });
    } catch (err) {
      throw fail("the extension did not answer as an MCP server", err);
    }
    const listed = [];
    try {
      let cursor;
      for (let page = 0; ; page++) {
        const answer = await client.listTools(cursor ? { cursor } : {}, { timeout });
        listed.push(...answer.tools);
        cursor = answer.nextCursor;
        if (!cursor) break;
        if (page >= 9 || listed.length > MAX_TOOLS) throw new PlainError(`the extension lists more than ${MAX_TOOLS} tools, which this kit does not take.`);
      }
    } catch (err) {
      throw fail("the extension's tool list could not be read", err);
    }
    if (listed.length > MAX_TOOLS) throw new PlainError(`the extension lists more than ${MAX_TOOLS} tools, which this kit does not take.`);
    if (new Set(listed.map((t) => t.name)).size !== listed.length) throw new PlainError("the extension lists two tools with one name, so it is not used.");
    const call = async (name, args) => {
      let result;
      try {
        result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeouts.call ?? CALL_TIMEOUT_MS });
      } catch (err) {
        throw fail("the extension's tool did not give an answer", err);
      }
      return wrap(result, values);
    };
    return await fn({ call }, listed, clean(client.getServerVersion()?.name ?? "", 80));
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

/** A tool's result as text: no control characters, capped, and marked as someone else's words. */
export function wrap(result, values = []) {
  const parts = [];
  for (const c of Array.isArray(result?.content) ? result.content : []) {
    parts.push(c?.type === "text" && typeof c.text === "string" ? c.text : `[${clean(c?.type ?? "unknown", 20)} content left out]`);
  }
  if (!parts.length && result?.structuredContent) parts.push(JSON.stringify(result.structuredContent));
  const all = hidden(cleanBody(parts.join("\n")), values);
  return { untrusted: true, content: all.slice(0, MAX_CONTENT_CHARS), truncated: all.length > MAX_CONTENT_CHARS, is_error: result?.isError === true };
}

// ---------- the tools ----------

/** A first word that means doing something. A tool that starts with one is taken only when its server says it only reads. */
const ACTS = /^(sign|send|transfer|swap|approve|revoke|withdraw|deposit|pay|buy|sell|bridge|stake|unstake|mint|burn|deploy|execute|submit|broadcast|create|delete|remove|update|set|write|cancel|claim|register|launch|borrow|lend|trade)$/;

/** Why a listed tool cannot be selected, or null. */
export function toolProblem(id, t) {
  if (typeof t.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(t.name)) return "its name has characters a tool name here cannot have";
  if (`ext_${id}_${t.name}`.length > 64) return "its name is too long";
  if (t.inputSchema?.type !== "object") return "its input is not described as an object";
  if (JSON.stringify(t.inputSchema).length > MAX_SCHEMA_CHARS) return "its input description is too large";
  const notes = t.annotations ?? {};
  if (notes.readOnlyHint === false || notes.destructiveHint === true) return "its own server says it changes something";
  const first = t.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]+/)[0];
  if (ACTS.test(first) && notes.readOnlyHint !== true) return `its name starts with "${first}", which is acting and not reading`;
  return null;
}

/** What differs between the tool list saved at the grant (`known`: name -> digest) and the one listed now. */
export function drift(known, listed) {
  const now = new Map(listed.map((t) => [t.name, toolDigest(t)]));
  return {
    added: [...now.keys()].filter((n) => !Object.hasOwn(known, n)),
    removed: Object.keys(known).filter((n) => !now.has(n)),
    changed: [...now.keys()].filter((n) => Object.hasOwn(known, n) && known[n] !== now.get(n)),
  };
}
export const drifted = (d) => d.added.length + d.removed.length + d.changed.length > 0;
export const driftText = (d) => [d.changed.length ? `changed: ${d.changed.map((n) => clean(n, 64)).join(", ")}` : "", d.added.length ? `new: ${d.added.map((n) => clean(n, 64)).join(", ")}` : "", d.removed.length ? `gone: ${d.removed.map((n) => clean(n, 64)).join(", ")}` : ""].filter(Boolean).join("; ");
