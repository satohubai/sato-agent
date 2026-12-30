// scripts/replay-answer.mjs says what a version of the kit does with a Sato Hub answer, offline. The answers an older version could not
// use are listed here, with what this one does.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/replay-answer.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NONE = { to: null, data: null, value: null, chain_id: null };
const WAIVED = { sato_fee_bps: 0, sato_fee_tier: null, sato_fee_side: null, sato_fee_token: null, sato_fee_waived: { reason: "token_pair", detail: "no fee on this pair" } };

test("this version uses every answer that carries a usable trade, and gives one reason for one that does not", () => {
  const cases = [
    { name: "as recorded", chain: "base", want: ["accept", []], warnings: [] },
    { name: "a field this version does not know", chain: "base", patch: { something_new: { a: 1 } }, want: ["accept", []], warnings: [] },
    { name: "not simulated by Sato Hub", chain: "base", patch: { simulation: { ok: false, error: "unavailable" } }, want: ["accept", []] },
    { name: "a fee named, less than the transaction takes", chain: "base", patch: { sato_fee_bps: 5 }, want: ["accept", []], warnings: ["high:fee_not_as_disclosed"] },
    { name: "every transaction field empty", chain: "base", patch: { tx: NONE, unavailable: "The venue could not build this route." }, want: ["refuse", ["no_transaction"]] },
    { name: "no transaction and nothing else either", chain: "base", patch: { tx: null, unavailable: "No venue returned a route." }, remove: ["venue", "router"], want: ["refuse", ["no_transaction"]] },
    { name: "Solana, as recorded", chain: "solana", want: ["accept", []] },
    { name: "Solana, fee waived", chain: "solana", patch: WAIVED, want: ["accept", []] },
  ];
  const file = join(mkdtempSync(join(tmpdir(), "sato-agent-replay-")), "cases.json");
  writeFileSync(file, JSON.stringify(cases));
  const r = spawnSync(process.execPath, [SCRIPT, "--cases", file, "--kit", ROOT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const rows = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, cases.length);
  for (const [i, c] of cases.entries()) {
    assert.deepEqual([rows[i].verdict, rows[i].rules], c.want, `${c.name}: ${rows[i].message}`);
    if (c.warnings) assert.deepEqual(rows[i].warnings, c.warnings, c.name);
  }
});
