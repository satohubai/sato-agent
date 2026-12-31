// `sato-agent` with nothing typed and neither input nor output on a terminal is what a host runs when its config lacks `mcp`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "sato-agent-hint-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", input: "", env: { PATH: process.env.PATH, HOME: dir, SATO_AGENT_HOME: join(dir, "agent") } });

test("piped and bare: the help on stdout as before, and one line on stderr that names `mcp`", () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, run("help").stdout);
  assert.match(r.stderr, /^sato-agent: this is the help text\. .*sato-agent mcp\n$/);
});

test("anything typed says nothing extra", () => {
  for (const args of [["help"], ["--version"], ["help", "--json"]]) assert.equal(run(...args).stderr, "", args.join(" "));
});
