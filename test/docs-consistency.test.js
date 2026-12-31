// The documents and manifests agree with each other and with the code: one version, one set of chains, pins that point at this
// release's tag, and no MCP config without `mcp`. CHANGELOG.md and the lines in HISTORY may name older versions.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { chainKeys, labelOf } from "../src/chains.js";
import { chainMatrix } from "../src/coverage/chains.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const DOCS = ["README.md", "BOT.md", "skills/sato-agent/SKILL.md", "python/README.md", ...readdirSync(new URL("../docs/", import.meta.url)).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
const version = JSON.parse(read("package.json")).version;
const labels = chainKeys().map(labelOf);

/** The only lines in DOCS that may name another version: notes about upgrading, and about what an older version saved. */
const HISTORY = [/^\s*(?:\*\*)?(?:After )?[Uu]pgrading (?:to|from) /, /saved by version \d+\.\d+\.\d+ or older/];
const current = (text) => text.split("\n").filter((line) => !HISTORY.some((h) => h.test(line))).join("\n");

test("every manifest carries the version of package.json", () => {
  const server = JSON.parse(read("server.json"));
  assert.equal(server.version, version);
  for (const p of server.packages) assert.equal(p.version, version);
  assert.equal(/^version = "([^"]+)"/m.exec(read("python/pyproject.toml"))[1], version);
  assert.equal(/__version__ = "([^"]+)"/.exec(read("python/src/sato_agent/__init__.py"))[1], version);
});

test("every pin and every named release in the documents is this version", () => {
  const PINS = [
    /(?<![-\w])sato-agent(?:\[\w+\])?(?:@|==)(\d+\.\d+\.\d+)/g,
    /satohubai\/sato-agent(?:#|\/(?:blob|tree|releases\/tag)\/)v(\d+\.\d+\.\d+)/g,
    /(?:This skill is for|^) *sato-agent (\d+\.\d+\.\d+)/gm,
  ];
  let found = 0;
  for (const doc of DOCS) {
    const text = current(read(doc));
    for (const pin of PINS) {
      for (const m of text.matchAll(pin)) {
        found++;
        assert.equal(m[1], version, `${doc}: ${m[0]}`);
      }
    }
    assert.doesNotMatch(text, /satohubai\/sato-agent\/(?:blob|tree)\/(?:main|master)\b/, `${doc}: a link to a branch that moves`);
  }
  assert.ok(found > 20, `only ${found} pins found`);
});

test("the chain lists name every chain the code has", () => {
  const names = (where, list, wanted = labels) => {
    for (const w of wanted) assert.ok(list.includes(w), `${where}: ${w} is missing`);
  };
  const skill = read("skills/sato-agent/SKILL.md");
  names("SKILL.md description", /^description: (.*)$/m.exec(skill)[1]);
  names("BOT.md chain question", /"Which chains should I work on\?([^"]*)"/.exec(read("BOT.md"))[1]);
  const keywords = JSON.parse(read("package.json")).keywords;
  names("package.json keywords", keywords, chainKeys().map((k) => (k === "bnb" ? "bnb-chain" : k)));
  let usages = 0;
  for (const doc of DOCS) {
    for (const [, list] of read(doc).matchAll(/--chains <([^>`]*(?:\\\|[^>`]*)*)>/g)) {
      if (!list.includes("base")) continue;
      usages++;
      names(`${doc} --chains usage`, list, chainKeys());
    }
  }
  assert.ok(usages > 0);
});

test("the table in SKILL.md says what `chains` says, row by row", () => {
  const skill = read("skills/sato-agent/SKILL.md");
  const matrix = chainMatrix();
  const ROWS = [
    ["balances", ["balances", "send", "fund", "overview", "report", "practice", "swap"]],
    ["x402 payments", ["x402"]],
    ["`bridge` from", ["bridge_from"]],
    ["`bridge` to", ["bridge_to"]],
    ["payment links", ["payment_links"]],
    ["gift cards", ["giftcards"]],
    ["Amazon US orders", ["amazon"]],
    ["ERC-8004", ["erc8004"]],
    ["price preview", ["price_preview"]],
  ];
  for (const [start, capabilities] of ROWS) {
    const row = skill.split("\n").find((l) => l.startsWith(`| ${start}`));
    assert.ok(row, `no row "${start}"`);
    const named = row.split("|")[2].split(",").map((s) => s.trim()).sort();
    for (const cap of capabilities) assert.deepEqual(named, matrix.filter((m) => m.capabilities[cap].supported).map((m) => m.label).sort(), `${start}: ${cap}`);
  }
});

test("every MCP config and add command starts the program with `mcp`", () => {
  let found = 0;
  const check = (where, words) => {
    found++;
    assert.ok(words.includes("mcp"), `${where}: ${words.join(" ")}`);
  };
  for (const doc of DOCS) {
    const text = read(doc);
    // JSON, TOML and YAML: an `args` list that names the package, or that follows a command which is the program itself.
    for (const m of text.matchAll(/(?:["']?command["']?\s*[:=]\s*["']([^"'\n]*)["'],?\s*)?["']?\bargs["']?\s*[:=]\s*\[([^\]]*)\]/g)) {
      const args = [...m[2].matchAll(/["']([^"']*)["']/g)].map((a) => a[1]);
      if (args.some((a) => /^sato-agent(@|$)/.test(a)) || /sato-agent$/.test(m[1] ?? "")) check(doc, args);
    }
    // `claude mcp add` and `codex mcp add`: what comes after `--` is the command the host will run.
    for (const [line, run] of text.matchAll(/^.*\b(?:claude|codex) mcp add\b.*? -- (.*)$/gm)) {
      if (run.includes("sato-agent")) check(`${doc}: ${line}`, run.replace(/`.*$/, "").trim().split(/\s+/));
    }
  }
  const server = JSON.parse(read("server.json"));
  for (const p of server.packages) check("server.json", (p.packageArguments ?? []).map((a) => a.value));
  assert.ok(found >= 8, `only ${found} MCP examples found`);
});
