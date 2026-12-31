// `sato-agent report [--since 24h|7d|<date>|all] [--format text|md|html|json] [--out <file>]`

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { flags, out } from "../cli/io.js";
import { PlainError, UsageError } from "../errors.js";
import { inPractice } from "../practice/suggest.js";
import { cleanStrings } from "../text.js";
import { readReport } from "./data.js";
import { RENDERERS } from "./render.js";

export function parseSince(raw, now = Date.now()) {
  const v = String(raw ?? "7d").trim();
  if (v === "all") return 0;
  const rel = /^(\d{1,4})(h|d)$/.exec(v);
  if (rel) return now - Number(rel[1]) * (rel[2] === "h" ? 3_600_000 : 86_400_000);
  const at = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(at)) throw new UsageError("--since takes a number of hours or days (24h, 7d), a date (2026-12-01), or all", "invalid_option_value");
  return at;
}

/** A new file only the owner can read; an existing one is never replaced, so no path can be overwritten by a report. */
function writeNew(path, text) {
  try {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code === "EEXIST") throw new PlainError(`${path} already exists; name a new file for --out`);
    throw new PlainError(`could not write ${path} (${err.code ?? "error"})`);
  }
}

async function report() {
  const format = flags.format ?? "text";
  if (format !== "json" && !Object.hasOwn(RENDERERS, format)) throw new UsageError("--format takes text, md, html or json", "invalid_option_value");
  const since = parseSince(flags.since);
  const data = cleanStrings(await readReport({ since }));
  const text = format === "json" ? JSON.stringify(data, null, 2) + "\n" : RENDERERS[format](data);
  if (flags.out === undefined) return out(text.trimEnd(), flags.format && format !== "json" ? { format, text, report: data } : { report: data });
  const path = resolve(flags.out);
  writeNew(path, inPractice(text));
  return out(`Report written to ${path}`, { written: path, format, open_items: data.open_items });
}

export async function main(command) {
  switch (command) {
    case "report": {
      return report();
    }
  }
}
