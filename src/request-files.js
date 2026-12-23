// `pay --header-file <path|->` and `--data-file <path|->`: a request's headers and body from a file or standard input, so that they are
// not process arguments that other programs on the computer can list. What is read fills the same flags as `--header` and `--data`,
// before the job takes its digest of them, so everything after this treats both forms alike. No error here repeats a path or a line:
// either can hold an API key.

import fs from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { UsageError } from "./errors.js";
import { home } from "./store.js";

const MAX_BYTES = 1024 * 1024;
const NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Is this file in the kit's folder, where the wallet, the settings and the records are? Links are followed. */
function inKit(path) {
  let real;
  try {
    real = fs.realpathSync.native(path);
  } catch {
    return false; // a pipe has no real path; a missing file is told by the read
  }
  return [home(), process.env.SATO_AGENT_HOME || join(homedir(), ".sato-agent")].some((folder) => {
    let kit;
    try {
      kit = fs.realpathSync.native(folder);
    } catch {
      return false;
    }
    const inside = relative(kit, real);
    return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  });
}

async function text(source, flag) {
  if (source !== "-" && inKit(source)) throw new UsageError(`--${flag} takes no file inside the kit's folder. Nothing was requested.`);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of source === "-" ? process.stdin : fs.createReadStream(source)) {
      size += chunk.length;
      if (size > MAX_BYTES) break;
      chunks.push(chunk);
    }
  } catch (err) {
    throw new UsageError(`what --${flag} names could not be read (${/^[A-Z]+$/.test(err.code) ? err.code : "read error"}). Nothing was requested.`);
  }
  if (size > MAX_BYTES) throw new UsageError(`--${flag} takes at most 1 MiB. Nothing was requested.`);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new UsageError(`what --${flag} names is not UTF-8 text. Nothing was requested.`);
  }
}

/** One header a line, written 'name: value'; empty lines are skipped. */
function headerLines(content) {
  const lines = content.split(/\r?\n/).flatMap((line, i) => {
    if (!line.trim()) return [];
    const at = line.indexOf(":");
    if (at <= 0 || !NAME.test(line.slice(0, at).trim()) || !VALUE.test(line.slice(at + 1).trim())) throw new UsageError(`line ${i + 1} of --header-file is not a header written 'name: value'. Nothing was requested.`);
    return [line.trim()];
  });
  if (!lines.length) throw new UsageError("--header-file has no header in it. Nothing was requested.");
  return lines;
}

/** Puts the two files' contents in `flags.header` and `flags.data`, and takes the file flags out. */
export async function readRequestFiles(flags) {
  const { "header-file": headerFile, "data-file": dataFile } = flags;
  if (headerFile !== undefined && flags.header !== undefined) throw new UsageError("give the headers with --header or with --header-file, not both");
  if (dataFile !== undefined && flags.data !== undefined) throw new UsageError("give the body with --data or with --data-file, not both");
  if (headerFile === "-" && dataFile === "-") throw new UsageError("standard input can be read once: only one of --header-file and --data-file can be -");
  if (headerFile !== undefined) flags.header = headerLines(await text(headerFile, "header-file"));
  if (dataFile !== undefined) flags.data = await text(dataFile, "data-file");
  delete flags["header-file"];
  delete flags["data-file"];
}
