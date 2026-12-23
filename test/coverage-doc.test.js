// docs/coverage.md states what the code covers. Its two generated tables are held to the code here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CAPABILITIES, chainMatrix } from "../src/coverage/chains.js";
import { COVERAGE } from "../src/hub/coverage.js";

const doc = readFileSync(new URL("../docs/coverage.md", import.meta.url), "utf8");
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/** The body rows of the Markdown table whose header line starts with `header`. */
function rows(header) {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => l.startsWith(header));
  assert.ok(at >= 0, `the table ${header}`);
  const out = [];
  for (let i = at + 2; i < lines.length && lines[i].startsWith("|"); i++) out.push(lines[i]);
  return out;
}

test("docs/coverage.md: the version, and the chain table equals the code's matrix", () => {
  assert.ok(doc.includes(`version ${pkg.version}.`));
  const matrix = chainMatrix();
  assert.ok(doc.includes(`| Capability | ${matrix.map((r) => r.label).join(" | ")} |`));
  const want = CAPABILITIES.map((c) => `| \`${c}\` | ${matrix.map((r) => (r.capabilities[c].supported ? "yes" : "no")).join(" | ")} |`);
  assert.deepEqual(rows("| Capability |"), want);
});

test("docs/coverage.md: the Hub tool table lists exactly the tools a command asks", () => {
  const want = Object.entries(COVERAGE)
    .filter(([, v]) => v.startsWith("kit_command: "))
    .map(([tool, v]) => `| \`${tool}\` | \`${v.slice("kit_command: ".length)}\` |`);
  assert.deepEqual(rows("| Hub tool |"), want);
});

test("docs/coverage.md: no host or framework is claimed as tested", () => {
  const hosts = rows("| Host or framework |");
  assert.ok(hosts.length > 0);
  for (const row of hosts) assert.match(row, /\| not yet tested on this host \|$/);
});
