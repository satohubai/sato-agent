// Reproducible setup (W0-4): every `policy set` command the docs tell an owner or a bot to run is accepted by the kit as
// written, and the Node version the kit declares is one every pinned dependency supports. Both are read from the files
// themselves (README.md, BOT.md, the skill, package.json, npm-shrinkwrap.json), so a doc or a dependency that drifts fails here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");
const BIN = join(root, "bin", "sato-agent.js");
const DOCS = ["README.md", "BOT.md", "skills/sato-agent/SKILL.md"];

// ---------------------------------------------------------------------------------------------------------------------------
// Documented `policy set` commands

// `sato-agent`, a bot's launcher (`~/sato-agent-NAME`), or nothing (BOT.md often writes the subcommand alone).
const PREFIX = String.raw`(?:sato-agent\s+|~\/sato-agent-[A-Za-z0-9_-]+\s+)?`;
const POLICY_SET = new RegExp(`^${PREFIX}policy set(?:\\s+(.*))?$`);

/** Every `policy set …` snippet in a doc: inline code spans, and lines of fenced code blocks (trailing `# comment` removed). */
function snippets(doc) {
  const text = read(doc);
  const found = [];
  const lines = text.split("\n");
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return;
    }
    if (fenced) {
      const cmd = line.trim().replace(/\s+#\s.*$/, "");
      const m = cmd.match(POLICY_SET);
      if (m) found.push({ doc, line: i + 1, raw: cmd, args: m[1] ?? "" });
      return;
    }
    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      // Inside a Markdown table a pipe is written `\|`.
      const cmd = span[1].replaceAll("\\|", "|").trim();
      const m = cmd.match(POLICY_SET);
      if (m) found.push({ doc, line: i + 1, raw: cmd, args: m[1] ?? "" });
    }
  });
  return found;
}

/** Split arguments, keeping a `<placeholder with spaces>` or a "quoted value" as one token. */
const tokens = (args) => args.match(/<[^>]*>|"[^"]*"|\S+/g) ?? [];

/**
 * A complete command: at least one flag, every flag followed by its value, and no synopsis marks (`[optional]`, `...`).
 * Anything else (`policy set`, `policy set --chains`, a synopsis) is a reference to the command, not one to run.
 */
function complete(args) {
  const t = tokens(args);
  if (!t.length || t.some((x) => /[[\]]|\.\.\.|…/.test(x))) return false;
  for (let i = 0; i < t.length; i++) {
    if (!t[i].startsWith("--")) return false;
    if (t[i + 1] === undefined || t[i + 1].startsWith("--")) return false;
    i++;
  }
  return true;
}

// The value used for a placeholder (`<owner's amount>`, `<answer>`, `CHAIN`, `<usd|none>`). The owner's choice in real life;
// any valid value here. A placeholder for a flag not in this table fails the test, so a new flag in the docs gets one.
const EXAMPLE = {
  "--chains": "base",
  "--per-tx": "10",
  "--per-day": "50",
  "--allow": "0x000000000000000000000000000000000000dEaD",
  "--perp-markets": "BTC,ETH",
  "--perp-max-order": "100",
  "--perp-max-day": "500",
  "--perp-max-leverage": "3",
  "--perp-max-orders-per-day": "10",
  "--swap-slippage-bps": "100",
  "--max-trades-per-day": "10",
  "--modules": "research,payments",
};
const isPlaceholder = (v) => /^<.*>$/.test(v) || /^[A-Z][A-Z_]*$/.test(v);

/** The argument lists a documented command stands for: placeholders filled in, and each `a|b` choice tried on its own. */
function variants(args) {
  const t = tokens(args);
  let out = [[]];
  for (let i = 0; i < t.length; i += 2) {
    const flag = t[i];
    const value = t[i + 1];
    let values;
    if (isPlaceholder(value)) {
      assert.ok(flag in EXAMPLE, `no example value for the placeholder of ${flag} (${value}): add one to EXAMPLE`);
      values = [EXAMPLE[flag]];
    } else values = value.split("|");
    out = out.flatMap((a) => values.map((v) => [...a, flag, v]));
  }
  return out;
}

// What a later `policy set` is measured against: limits already set, on two chains.
const FIRST = ["--chains", "base,solana", "--per-tx", "10", "--per-day", "50"];
const isFirst = (argv) => ["--chains", "--per-tx", "--per-day"].every((f) => argv.includes(f));

function runIn(home, ...args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, HOME: home, SATO_AGENT_HOME: join(home, "agent"), SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" },
    encoding: "utf8",
  });
}

const all = DOCS.flatMap(snippets);
const runnable = all.filter((s) => complete(s.args));

test("the docs' setup commands are found (the extractor is not silently empty)", () => {
  const raws = runnable.map((s) => `${s.doc}: ${s.raw}`);
  const has = (doc, re) => assert.ok(runnable.some((s) => s.doc === doc && re.test(s.raw)), `${doc}: no complete command matching ${re}\nfound:\n${raws.join("\n")}`);
  has("README.md", /^sato-agent policy set --chains <.*> --per-tx <owner's amount> --per-day <owner's amount>$/);
  has("README.md", /^sato-agent policy set --approval ask --check-gate no --on-check-unavailable refuse$/);
  has("README.md", /^sato-agent policy set --perps on /);
  has("BOT.md", /^~\/sato-agent-NAME policy set --chains CHAIN --per-tx <answer> --per-day <answer>$/);
  has("BOT.md", /^policy set --check-gate no --on-check-unavailable refuse$/);
  has("BOT.md", /^~\/sato-agent-NAME policy set --perps on /);
  assert.ok(runnable.length >= 15, `only ${runnable.length} complete commands found:\n${raws.join("\n")}`);
});

test("every complete `policy set` command in README.md, BOT.md and SKILL.md is accepted by the kit as written", () => {
  const failures = [];
  for (const s of runnable) {
    for (const argv of variants(s.args)) {
      const home = mkdtempSync(join(tmpdir(), "sato-agent-setup-docs-"));
      if (!isFirst(argv)) {
        const first = runIn(home, "policy", "set", ...FIRST);
        assert.equal(first.status, 0, `the starting policy was refused: ${first.stderr}`);
      }
      const r = runIn(home, "policy", "set", ...argv);
      if (r.status !== 0) failures.push(`${s.doc}:${s.line} \`${s.raw}\` as \`policy set ${argv.join(" ")}\` exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
    }
  }
  assert.deepEqual(failures, [], `documented commands the kit refuses:\n${failures.join("\n")}`);
});

test("the check gate needs its unavailable-check choice: the docs say so, and the kit still has no default for it", () => {
  // The rule the README once missed (2026-12-21): `--check-gate no` alone is refused, so every doc that offers the gate pairs it.
  const home = mkdtempSync(join(tmpdir(), "sato-agent-setup-docs-"));
  assert.equal(runIn(home, "policy", "set", ...FIRST).status, 0);
  const alone = runIn(home, "policy", "set", "--approval", "ask", "--check-gate", "no");
  assert.equal(alone.status, 1);
  assert.match(alone.stderr, /with --check-gate on, also choose --on-check-unavailable allow\|refuse.*for example: sato-agent policy set --check-gate no --on-check-unavailable refuse/);
  for (const s of all.filter((x) => /--check-gate (no|caution)\b/.test(x.raw) && complete(x.args))) {
    assert.match(s.raw, /--on-check-unavailable (allow|refuse)/, `${s.doc}:${s.line} sets the gate without --on-check-unavailable`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// The Node floor

const parseVersion = (v) => {
  const m = String(v).trim().match(/^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/);
  if (!m) throw new Error(`cannot read the version "${v}"`);
  const n = (x) => (x === undefined || /[xX*]/.test(x) ? null : Number(x));
  return [Number(m[1]), n(m[2]), n(m[3])];
};
const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};

/** Does the exact version `v` satisfy one comparator (`>=20.18.0`, `^14.21.3`, `~1.2`, `16`, `*`)? Unknown syntax throws. */
function satisfiesOne(v, comparator) {
  if (comparator === "*" || comparator === "") return true;
  const m = comparator.match(/^(>=|<=|>|<|=|\^|~)?\s*(v?\d[\w.*]*)$/);
  if (!m) throw new Error(`cannot read the engines comparator "${comparator}"`);
  const op = m[1] ?? "";
  const p = parseVersion(m[2]);
  const lo = [p[0], p[1] ?? 0, p[2] ?? 0];
  switch (op) {
    case ">=":
      return cmp(v, lo) >= 0;
    case ">":
      return cmp(v, lo) > 0;
    case "<=":
      return cmp(v, lo) <= 0;
    case "<":
      return cmp(v, lo) < 0;
    case "^": {
      if (cmp(v, lo) < 0) return false;
      if (lo[0] > 0) return v[0] === lo[0];
      if (lo[1] > 0) return v[0] === 0 && v[1] === lo[1];
      return v[0] === 0 && v[1] === 0 && v[2] === lo[2];
    }
    case "~":
      return cmp(v, lo) >= 0 && v[0] === lo[0] && (p[1] === null || v[1] === lo[1]);
    default:
      // "16", "16.x", "16.1", "=16.1.2": every part given must match.
      return p.every((x, i) => x === null || v[i] === x);
  }
}

/** A range: `a || b`, each side a space-separated set of comparators that must all hold. An operator may stand apart from its version (`>= 18`). */
const satisfies = (version, range) =>
  range.split("||").some((set) => set.trim().replace(/([<>=~^])\s+(?=v?\d)/g, "$1").split(/\s+/).every((c) => satisfiesOne(parseVersion(version), c)));

const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("npm-shrinkwrap.json"));

test("the range checker reads the engines forms the shrinkwrap uses", () => {
  assert.equal(satisfies("20.18.0", ">=20.18.0"), true);
  assert.equal(satisfies("20.18.0", ">=22.12.0"), false);
  assert.equal(satisfies("20.18.0", "^12.17.0 || ^14.13 || >=16.0.0"), true);
  assert.equal(satisfies("15.0.0", "^12.17.0 || ^14.13 || >=16.0.0"), false);
  assert.equal(satisfies("20.18.0", "^14.21.3 || >=16"), true);
  assert.equal(satisfies("20.18.0", ">=20"), true);
  assert.equal(satisfies("20.18.0", ">=18 <20"), false);
  assert.equal(satisfies("20.18.0", "20.x"), true);
  assert.equal(satisfies("20.18.0", ">= 0.10"), true);
  assert.equal(satisfies("20.18.0", ">= 22"), false);
  assert.equal(satisfies("20.18.0", ">= 18 < 20"), false);
  assert.throws(() => satisfies("20.18.0", "node@lts"), /cannot read/);
});

test("the declared Node floor is supported by every package the shrinkwrap pins", () => {
  const declared = pkg.engines?.node;
  const m = String(declared).match(/^>=\s*(\d+(?:\.\d+){0,2})$/);
  assert.ok(m, `package.json engines.node must be a plain floor like ">=20.18" (got ${declared})`);
  const floor = m[1];
  // The shrinkwrap's own copy of the root package agrees with package.json.
  assert.deepEqual(lock.packages[""].engines, pkg.engines, "npm-shrinkwrap.json is stale: regenerate it");
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies, "npm-shrinkwrap.json is stale: regenerate it");
  const above = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || !entry.engines?.node) continue;
    if (!satisfies(floor, entry.engines.node)) above.push(`${path}@${entry.version} needs node ${entry.engines.node}`);
  }
  assert.deepEqual(above, [], `package.json says node ${declared}, but these pinned packages do not support ${floor}:\n${above.join("\n")}`);
});

test("README states the same Node floor as package.json", () => {
  const floor = pkg.engines.node.replace(/^>=\s*/, "");
  assert.match(read("README.md"), new RegExp(`with Node ${floor.replaceAll(".", "\\.")}\\+`));
});

// README and BOT.md also say what happens on Node 20: a plain install goes through, with commander the reason for the floor.
// Grok Bot computers run Node 20, so nothing else the kit pins may stop supporting it without this failing.
test("apart from the commander helper, every pinned package still supports Node 20.18", () => {
  const above = Object.entries(lock.packages)
    .filter(([path, e]) => path && e.engines?.node && !path.endsWith("node_modules/commander") && !satisfies("20.18.0", e.engines.node))
    .map(([path, e]) => `${path}@${e.version} needs node ${e.engines.node}`);
  assert.deepEqual(above, []);
  for (const doc of ["README.md", "BOT.md"]) assert.match(read(doc), /EBADENGINE/);
});

test("commander is pinned in the shrinkwrap (the override that keeps a repo install quiet on Node 20)", () => {
  // @solana/errors pins commander 15.0.0 (Node >=22.12) for its own command-line tool; the override puts 14.0.2 (Node >=20) there.
  assert.deepEqual(pkg.overrides, { "@solana/errors": { commander: "14.0.2" } });
  const copies = Object.entries(lock.packages).filter(([p]) => p.endsWith("node_modules/commander"));
  assert.ok(copies.length > 0);
  for (const [p, e] of copies) assert.equal(e.version, "14.0.2", `${p} is commander ${e.version}`);
});

test("the kit never loads commander: not from any of its modules, `help` or `doctor`", () => {
  // A `github:` install does not use npm-shrinkwrap.json, so it still gets commander 15 (Node >=22.12) next to @solana/errors.
  // That is harmless only while nothing the kit runs imports it; this holds the kit to that.
  const preload = pathToFileURL(join(root, "test", "no-commander-preload.js")).href;
  const files = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) walk(join(dir, d.name));
      else if (d.name.endsWith(".js")) files.push(pathToFileURL(join(dir, d.name)).href);
    }
  };
  walk(join(root, "src"));
  assert.ok(files.length > 20, "src was walked");
  const home = mkdtempSync(join(tmpdir(), "sato-agent-setup-docs-"));
  const env = { ...process.env, HOME: home, SATO_AGENT_HOME: join(home, "agent"), SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" };
  const script = `for (const f of ${JSON.stringify(files)}) await import(f);`;
  const runs = [
    ["--import", preload, "--input-type=module", "-e", script],
    ["--import", preload, BIN, "help"],
    ["--import", preload, BIN, "doctor", "--json"],
  ];
  for (const args of runs) {
    const r = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    const label = args.slice(2).join(" ").slice(0, 60);
    assert.doesNotMatch(r.stderr, /COMMANDER_LOADED/, `${label}: ${r.stderr}`);
    assert.equal(r.status, 0, `${label} exited ${r.status}: ${r.stderr}`);
  }
});
