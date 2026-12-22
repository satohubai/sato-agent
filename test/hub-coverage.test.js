// Every public Sato Hub tool has a line in src/hub/coverage.js, and each line is true of this kit.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMANDS } from "../src/commands.js";
import { COVERAGE } from "../src/hub/coverage.js";
import { HUB_READS, RESEARCH_TOOLS } from "../src/research/client.js";

const { tools } = JSON.parse(readFileSync(new URL("./fixtures/hub/tools-list.json", import.meta.url), "utf8"));
const WRITES = ["route_swap", "swap", "route_perp", "route_lp", "route_launch", "create_agent", "register_agent", "join_passport", "passport_action", "submit_project", "watch"].map((n) => `onchain_agent_${n}`);

/** The tools a coverage table says nothing about. */
const uncovered = (list, table) => list.filter((t) => !Object.hasOwn(table, t));

test("every Hub tool has a disposition, and the table names no tool that is not there", () => {
  assert.deepEqual(uncovered(tools, COVERAGE), []);
  assert.deepEqual(Object.keys(COVERAGE).filter((t) => !tools.includes(t)), []);
  for (const [tool, line] of Object.entries(COVERAGE)) assert.match(line, /^(kit_command|excluded|deferred): \S/, tool);
});

test("a tool the Hub gains, with no line, is found", () => {
  assert.deepEqual(uncovered([...tools, "onchain_agent_new_thing"], COVERAGE), ["onchain_agent_new_thing"]);
});

test("every write tool is excluded, and no read of the kit reaches one", () => {
  for (const tool of WRITES) assert.equal(COVERAGE[tool], "excluded: write", tool);
  const asked = [...Object.values(HUB_READS).map((r) => r.tool), ...Object.values(RESEARCH_TOOLS)];
  assert.deepEqual(asked.filter((t) => WRITES.includes(t)), []);
  for (const { args } of Object.values(HUB_READS)) assert.ok(!args.includes("save") && !args.includes("public"), "nothing that saves can be sent");
});

test("a `kit_command` line names a command of this kit, and every library read has its line", () => {
  const names = COMMANDS.map((c) => c.name);
  for (const [tool, line] of Object.entries(COVERAGE)) if (line.startsWith("kit_command: ")) assert.ok(names.includes(line.slice("kit_command: ".length)), tool);
  for (const [command, { tool }] of Object.entries(HUB_READS)) assert.equal(COVERAGE[tool], `kit_command: ${command}`, command);
});
