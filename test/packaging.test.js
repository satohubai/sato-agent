// What npm would publish or install: `npm pack` on this folder. Nothing here publishes. The list holds only what runs and its
// documents, nothing key-shaped, and stays under the sizes below. The packed kit is then unpacked and run: `--dry-run` on every
// perps command sends nothing and loads no signer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { raisesTakeEffect } from "./helpers.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const ONLY_LOCAL = new URL("./stubs/only-local.mjs", import.meta.url).href;
const RECORD = new URL("./stubs/record-run.mjs", import.meta.url).href;

// The sizes with docs/ in the package (2026-12-23): 1.03 MB packed, 3.35 MB unpacked, 220 files. The limits are about 14% over
// them. Raise a limit on purpose, never by accident.
const MAX_PACKED = 1_170_000;
const MAX_UNPACKED = 3_830_000;

const dir = mkdtempSync(join(tmpdir(), "sato-agent-pack-"));
const HL_STATE = join(dir, "hl.json");
const FETCH_LOG = join(dir, "requests.log");
const HL_FRESH = JSON.stringify({ fee: 0, agents: [] });
writeFileSync(HL_STATE, HL_FRESH);
writeFileSync(FETCH_LOG, "");
after(() => rmSync(dir, { recursive: true, force: true }));

const npmPack = (...args) => {
  const r = spawnSync("npm", ["pack", "--json", "--ignore-scripts", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, npm_config_cache: join(dir, "npm-cache"), npm_config_update_notifier: "false", npm_config_offline: "true" },
  });
  assert.equal(r.status, 0, r.stderr);
  return Object.values(JSON.parse(r.stdout))[0];
};

let listed;
let packed; // the unpacked tarball's own folder
before(() => {
  listed = npmPack("--dry-run");
  const made = npmPack("--pack-destination", dir);
  const x = spawnSync("tar", ["-xzf", join(dir, made.filename), "-C", dir], { encoding: "utf8" });
  assert.equal(x.status, 0, x.stderr);
  packed = join(dir, "package");
  symlinkSync(join(ROOT, "node_modules"), join(packed, "node_modules"), "dir"); // the dependencies are this folder's, not the network's
});

test("the manifest names what npm needs: name, bin, exports, repository, licence, not private", () => {
  assert.equal(pkg.name, "sato-agent");
  assert.deepEqual(pkg.bin, { "sato-agent": "bin/sato-agent.js" });
  assert.deepEqual(pkg.exports, { "./package.json": "./package.json" });
  assert.equal(pkg.repository.url, "git+https://github.com/satohubai/sato-agent.git");
  assert.equal(pkg.license, "MIT");
  assert.notEqual(pkg.private, true);
});

// The official MCP Registry reads server.json and checks that the npm package of that version names the same server (`mcpName`).
test("server.json agrees with package.json, fits the registry's description limit and is in the package", () => {
  const server = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8"));
  assert.equal(pkg.mcpName, server.name);
  assert.equal(server.version, pkg.version);
  assert.deepEqual(server.packages.map((p) => [p.registryType, p.identifier, p.version, p.transport.type]), [["npm", pkg.name, pkg.version, "stdio"]]);
  assert.deepEqual(server.packages[0].packageArguments, [{ type: "positional", value: "mcp" }]);
  assert.ok(server.description.length <= 100, `${server.description.length} characters`);
  assert.ok(listed.files.some((f) => f.path === "server.json"), "server.json is not in the package");
});

test("the package holds only what runs and its documents: no test, script, .env or other dev file", () => {
  const paths = listed.files.map((f) => f.path);
  const top = /^(?:bin\/|src\/|skills\/|docs\/[^/]+\.md$|(?:package\.json|npm-shrinkwrap\.json|server\.json|README\.md|BOT\.md|CHANGELOG\.md|LICENSE|TRADEMARKS\.md)$)/;
  assert.deepEqual(paths.filter((p) => !top.test(p)), []);
  assert.deepEqual(paths.filter((p) => /(^|\/)(tests?|fixtures?|stubs|node_modules)\/|\.test\.[cm]?js$|(^|\/)\.[^/]+|\.(pem|key|p12|tgz|log)$/i.test(p)), []);
  for (const need of ["package.json", "npm-shrinkwrap.json", "README.md", "BOT.md", "CHANGELOG.md", "LICENSE", pkg.bin["sato-agent"], "skills/sato-agent/SKILL.md"]) {
    assert.ok(paths.includes(need), `${need} is not in the package`);
  }
  const bin = join(packed, pkg.bin["sato-agent"]);
  assert.match(readFileSync(bin, "utf8"), /^#!\/usr\/bin\/env node\n/);
  assert.ok(statSync(bin).mode & 0o111, "the bin file is not executable");
});

test("no file in the package holds key-shaped text", () => {
  // Public onchain values, by name: ERC-20 and ERC-1155 event topics, and deBridge's order-taker id.
  const PUBLIC = new Set([
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62",
    "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb",
    "0x1bdded375f57c27748f09ce52b7a6e2dc46f6c04d61da47e55747e4fed7e7931",
    "0xfc8703fd57380f9dd234a89dce51333782d49c5902f307b02f03e014d18fe471",
  ]);
  const SHAPES = {
    "a private key block": /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    "an API secret": /\b(?:sk_live_[0-9A-Za-z]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,})/g,
    "64 hex digits (an EVM key's shape)": /(?<![0-9A-Za-z])(?:0x)?[0-9a-fA-F]{64}(?![0-9A-Za-z])/g,
    "80 or more base58 characters (a Solana key's shape)": /(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9A-Za-z])/g,
  };
  const found = [];
  for (const { path } of listed.files) {
    const text = readFileSync(join(packed, path), "utf8");
    for (const [what, shape] of Object.entries(SHAPES)) {
      for (const m of text.match(shape) ?? []) if (!PUBLIC.has(m.toLowerCase())) found.push(`${path}: ${what}`); // never the text itself
    }
  }
  assert.deepEqual(found, []);
});

test("every relative link in the packed documents points at a file in the package", () => {
  const paths = new Set(listed.files.map((f) => f.path));
  const broken = [];
  for (const doc of paths) {
    if (!doc.endsWith(".md")) continue;
    for (const [, to] of readFileSync(join(packed, doc), "utf8").matchAll(/\]\(([^)\s#:]+)(?:#[^)\s]*)?\)/g)) {
      if (!paths.has(posix.join(posix.dirname(doc), to))) broken.push(`${doc} -> ${to}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("the package stays under its recorded size", () => {
  assert.ok(listed.size <= MAX_PACKED, `packed ${listed.size} bytes, limit ${MAX_PACKED}`);
  assert.ok(listed.unpackedSize <= MAX_UNPACKED, `unpacked ${listed.unpackedSize} bytes, limit ${MAX_UNPACKED}`);
});

// A user's install does not take the versions from this repo's lock: npm resolves the ranges again. So the tarball is installed as a
// user would, from npm's cache alone (no network), by an npm that is told it runs on the oldest Node the package states. One package
// in that tree excludes it: commander 15, which @solana/errors depends on for its own command-line tool and the kit never loads
// (test/setup-docs.test.js holds it to that). So a normal install warns once and a strict one fails, as the README says. A second such
// package fails this test.
test("an install of the packed kit on the stated Node floor: commander 15 is the one package that excludes it", (t) => {
  const floor = `${pkg.engines.node.match(/^>=(\d+\.\d+)$/)[1]}.0`;
  const cache = process.env.SATO_TEST_NPM_CACHE || process.env.npm_config_cache;
  const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (!cache) return t.skip("no npm cache was named, so there is nothing to install from: run `npm test`, or set SATO_TEST_NPM_CACHE");
  if (!existsSync(npmCli)) return t.skip("npm's own program file was not found next to this Node");

  const preload = fileURLToPath(new URL("./stubs/fake-node-version.cjs", import.meta.url));
  const tarball = join(dir, npmPack("--pack-destination", dir).filename);
  const install = (...options) => {
    const into = mkdtempSync(join(dir, "install-"));
    return spawnSync(process.execPath, ["--require", preload, npmCli, "install", ...options, "--ignore-scripts", "--no-audit", "--no-fund", "--offline", tarball], {
      cwd: into,
      encoding: "utf8",
      timeout: 180_000,
      env: { PATH: process.env.PATH, HOME: into, TMPDIR: process.env.TMPDIR, SATO_FAKE_NODE: floor, npm_config_cache: cache, npm_config_update_notifier: "false" },
    });
  };

  // npm warns for every installed package whose `engines` leaves out the running Node, so the warnings are the whole list.
  const normal = install();
  if (/ENOTCACHED/.test(normal.stderr)) return t.skip("offline, and npm's cache does not hold every package of the tree");
  assert.equal(normal.status, 0, `on node ${floor}:\n${normal.stderr}`);
  const excluding = [...normal.stderr.matchAll(/EBADENGINE\s+package: '([^']+)'/g)].map((m) => m[1]);
  assert.equal(excluding.length, 1, `packages that exclude node ${floor}: ${excluding.join(", ") || "none seen"}`);
  assert.match(excluding[0], /^commander@15\./);

  const strict = install("--engine-strict");
  assert.notEqual(strict.status, 0, `a strict install passed on node ${floor}: the README and this test are out of date`);
  assert.match(strict.stderr, /EBADENGINE/);
  assert.match(strict.stderr, /commander@15\./);
});

// A host that reads skills parses this header as YAML, and skips the skill when it cannot. No YAML library is among the kit's
// dependencies, so this is a strict subset: `key: value` lines and one level of nesting, where a value is a quoted string that
// covers its whole line, or plain text that YAML cannot read as anything else.
function skillHeader(text) {
  const block = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(block, "SKILL.md has no header");
  const header = {};
  let nest = null;
  for (const line of block[1].split("\n")) {
    const m = line.match(/^( {2})?([a-z][a-z-]*):(?: (.*))?$/);
    assert.ok(m, `not a "key: value" line: ${line.slice(0, 60)}`);
    const [, indent, key, value] = m;
    const into = indent ? nest : header;
    assert.ok(into && !(key in into), `${key} is misplaced or repeated`);
    if (value === undefined) {
      assert.ok(!indent, `${key} has no value`);
      nest = into[key] = {};
      continue;
    }
    if (value.startsWith("'")) {
      assert.match(value, /^'(?:[^']|'')*'$/, `${key}: the single-quoted string does not cover the whole line`);
      into[key] = value.slice(1, -1).replaceAll("''", "'");
    } else if (value.startsWith('"')) {
      assert.match(value, /^"(?:[^"\\]|\\["\\])*"$/, `${key}: the double-quoted string does not cover the whole line`);
      into[key] = JSON.parse(value);
    } else {
      assert.doesNotMatch(value, /^[-?:,[\]{}#&*!|>%@`\s]|: | #|:$|\s$/, `${key}: not safe as plain YAML text`);
      into[key] = value === "true" ? true : value === "false" ? false : value;
    }
  }
  return header;
}

test("the skill's header is valid YAML, with a name and a description a skill host accepts", () => {
  const header = skillHeader(readFileSync(join(ROOT, "skills/sato-agent/SKILL.md"), "utf8"));
  assert.equal(header.name, "sato-agent");
  assert.equal(typeof header.description, "string");
  assert.ok(header.description.length > 0 && header.description.length <= 1024, `${header.description?.length} characters`);
  assert.equal(typeof header["when-to-use"], "string");
  // The form that broke it: quoted phrases separated by commas.
  assert.throws(() => skillHeader('---\nwhen-to-use: "a", "b"\n---\n'));
});

/** The packed kit's CLI. `preload` is one test stub; NODE_OPTIONS is cleared so that nothing else is loaded into it. */
const kit = (home, args, preload, env = {}) =>
  spawnSync(process.execPath, ["--import", preload, join(packed, pkg.bin["sato-agent"]), ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: home, SATO_AGENT_HL_TESTNET: "1", SATO_TEST_HL_STATE: HL_STATE, SATO_TEST_FETCH_LOG: FETCH_LOG, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable", ...env },
  });

let localFetch;
/** A throwaway folder that can trade on Hyperliquid testnet with no approval per order, so a real command would act. */
async function tradingHome() {
  const home = mkdtempSync(join(dir, "trading-"));
  const was = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { SATO_AGENT_HOME: home, SATO_AGENT_HL_TESTNET: "1", SATO_TEST_HL_STATE: HL_STATE, SATO_TEST_FETCH_LOG: FETCH_LOG });
  try {
    await import("./stubs/only-local.mjs"); // the setup never leaves this computer
    // The module runs once, and the finally below puts the real fetch back: a second setup must put the stand-in in place again.
    localFetch ??= globalThis.fetch;
    globalThis.fetch = localFetch;
    const { initWallet } = await import("../src/wallet.js");
    const { setPolicy } = await import("../src/policy.js");
    const { NeedsApproval } = await import("../src/errors.js");
    const { perpsEnable } = await import("../src/perps/setup.js");
    initWallet();
    setPolicy({ chains: "base", perTx: "10", perDay: "20", approval: "auto", swapSlippageBps: "100" });
    setPolicy({ perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" });
    for (let approve = null, i = 0; i < 6; i++) {
      try {
        await perpsEnable({ network: "testnet", keyDays: "30", approve });
        break;
      } catch (e) {
        if (!(e instanceof NeedsApproval)) throw e;
        approve = e.approval.code;
      }
    }
    raisesTakeEffect();
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
    Object.assign(process.env, was);
  }
  return home;
}

const snapshot = (home) =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name))
    .sort()
    .map((p) => `${p} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);

const PERPS_PLANNED = [
  ["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2"],
  ["perps", "close", "--market", "BTC"],
];
const PERPS = [
  ["perps", "close-all"],
  ["perps", "enable", "--key-days", "30"],
  ["perps", "revoke"],
];

test("the packed kit: --dry-run on a perps command with no dry run sends nothing, loads no signer and changes no file", async () => {
  const home = await tradingHome();
  // The folder can trade and the packed kit reaches the stand-in exchange, so "no request" below means something.
  writeFileSync(FETCH_LOG, "");
  const seen = kit(home, ["perps", "positions", "--json"], ONLY_LOCAL);
  assert.equal(seen.status, 0, seen.stderr);
  assert.equal(JSON.parse(seen.stdout).positions.length, 1);
  assert.ok(readFileSync(FETCH_LOG, "utf8").includes("hyperliquid-testnet"), "the stand-in exchange was not asked");

  const filesBefore = snapshot(home);
  const exchange = readFileSync(HL_STATE, "utf8"); // it writes here what it was sent to approve
  let n = 0;
  for (const args of PERPS) {
    for (const json of [[], ["--json"]]) {
      const log = join(dir, `run-${n++}.log`);
      const line = [...args, "--dry-run", ...json].join(" ");
      const r = kit(home, [...args, "--dry-run", ...json], RECORD, { SATO_TEST_RUN_LOG: log, SATO_TEST_WATCH: home });
      assert.equal(r.status, 2, `${line}\n${r.stderr}`);
      assert.match(r.stderr, /has no dry run/, line);
      const lines = readFileSync(log, "utf8").split("\n");
      assert.ok(lines.some((l) => l.endsWith("/package/src/dry-run.js")), `${line}: the packed kit was not the one that ran`);
      assert.deepEqual(lines.filter((l) => l.startsWith("net ")), [], `${line}: it tried the network`);
      assert.deepEqual(lines.filter((l) => l.startsWith("file ")), [], `${line}: it touched the folder`);
      // viem's chain list and its helpers do load (src/chains.js): the kit's own wallet, ledger and perps code, and what makes a signer, do not.
      assert.deepEqual(lines.filter((l) => /^load .*\/(src\/(wallet|ledger|approvals|policy|integrity|base|solana)\.js|src\/(cli\/perps\.js|perps\/)|viem\/_esm\/accounts\/privateKeyToAccount\.js|node_modules\/(@solana|@solana-program|@x402)\/)/.test(l)), [], `${line}: it loaded a signer or the trading code`);
    }
  }
  assert.deepEqual(snapshot(home), filesBefore);
  assert.equal(readFileSync(HL_STATE, "utf8"), exchange, "the stand-in exchange changed: something was submitted");
});

test("the packed kit: --dry-run on perps open and close shows the order, sends no order and changes no file", async () => {
  const home = await tradingHome();
  const filesBefore = snapshot(home);
  const exchange = readFileSync(HL_STATE, "utf8");
  for (const args of PERPS_PLANNED) {
    for (const json of [[], ["--json"]]) {
      writeFileSync(FETCH_LOG, "");
      const line = [...args, "--dry-run", ...json].join(" ");
      const r = kit(home, [...args, "--dry-run", ...json], ONLY_LOCAL);
      assert.equal(r.status, 0, `${line}\n${r.stderr}`);
      if (json.length) {
        const d = JSON.parse(r.stdout);
        assert.deepEqual([d.dry_run, d.signed, d.sent], [true, false, false], line);
      } else assert.match(r.stdout, /DRY RUN[\s\S]*Nothing was signed, sent or saved\./, line);
      const asked = readFileSync(FETCH_LOG, "utf8");
      assert.ok(asked.includes("hyperliquid-testnet"), `${line}: the stand-in exchange was not read`);
      assert.doesNotMatch(asked, /\/exchange|\/api\/route/, line);
    }
  }
  assert.deepEqual(snapshot(home), filesBefore);
  assert.equal(readFileSync(HL_STATE, "utf8"), exchange, "the stand-in exchange changed: something was submitted");
});
