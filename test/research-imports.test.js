// src/research/ stays independent of the wallet: this walks everything it imports, file by file, and fails when it reaches a module
// that is not on the short list below. The list is what is allowed, not what is forbidden, so a new module has to be put here by hand,
// after reading what it touches.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FOLDER = resolve(ROOT, "src/research");
/** Outside src/research: the chain registry (facts only), the check of Sato Hub's signature with its public key, text cleaning, and the kit's version. */
const ALLOWED = ["src/chains.js", "src/hub-signature.js", "src/text.js", "src/version.js"];
/** Modules that are not the kit's own, and who may use them. node:fs is only for package.json; viem/chains is a list of chain ids. */
const BUILTINS = { "node:crypto": ["src/hub-signature.js"], "node:fs": ["src/version.js"], "viem/chains": ["src/chains.js"] };
/** What the folder must never reach, by name, so that a mistake in ALLOWED is caught as well. */
const WALLET_SIDE = /(^|\/)(wallet|settings|policy|approvals|approval|ledger|reconcile|store|integrity|last-outcome|kit-update|satohub|purchase|base|solana|x402|registry|passport[^/]*|referral[^/]*|doctor)\.js$|^src\/(swap|bridge|send|perps|checkout|buy)\//;

/** Every module a file imports: `import ... from`, `import "..."`, `export ... from`, `import("...")` and `require("...")`. */
function importsOf(file) {
  const source = readFileSync(file, "utf8").replace(/\/\*[^]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found = [...source.matchAll(/^\s*(?:import|export)\b(?:[^"';]*?\bfrom)?\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']/gm)].map((m) => m[1] ?? m[2]);
  // A module name that is worked out while the program runs cannot be followed, so there must be none.
  const hidden = [...source.matchAll(/\b(?:import|require)\s*\((?!\s*["'][^"']+["']\s*\))/g)].length;
  return { found, hidden };
}

/** Everything reachable from `files`: { files: ["src/..."], outside: [{ name, from }], hidden: ["src/..."] }. */
function walk(files) {
  const seen = new Set();
  const outside = [];
  const hidden = [];
  const queue = [...files];
  while (queue.length) {
    const file = queue.pop();
    const name = relative(ROOT, file);
    if (seen.has(name)) continue;
    seen.add(name);
    const { found, hidden: count } = importsOf(file);
    if (count) hidden.push(name);
    for (const to of found) {
      if (!to.startsWith(".")) outside.push({ name: to, from: name });
      else {
        const next = resolve(dirname(file), to);
        assert.ok(existsSync(next), `${name} imports ${to}, which does not exist`);
        queue.push(next);
      }
    }
  }
  return { files: [...seen].sort(), outside, hidden };
}

const own = readdirSync(FOLDER, { recursive: true }).map(String).filter((f) => /\.(js|mjs|cjs)$/.test(f)).map((f) => resolve(FOLDER, f));

test("src/research reaches only its own files and the modules on the list", () => {
  assert.ok(own.length >= 4);
  const graph = walk(own);
  assert.deepEqual(graph.hidden, [], "no import whose name is worked out at run time");
  assert.deepEqual(graph.files.filter((f) => !f.startsWith("src/research/")), ALLOWED);
  assert.deepEqual(graph.files.filter((f) => WALLET_SIDE.test(f)), [], "no wallet, key, limit, approval, ledger or signing module");
  for (const { name, from } of graph.outside) assert.ok(BUILTINS[name]?.includes(from), `${from} imports ${name}`);
});

test("nothing in the folder names the file system, the home folder or a child process", () => {
  for (const file of own) assert.doesNotMatch(readFileSync(file, "utf8"), /node:(fs|os|child_process|net|worker_threads|module)|homedir|process\.(cwd|chdir|binding)|createRequire/, relative(ROOT, file));
});

test("the walk does find those modules where they are used", () => {
  // Without this, a walk that finds nothing would pass.
  const cli = walk([resolve(ROOT, "bin/sato-agent.js")]);
  for (const f of ["src/wallet.js", "src/ledger.js", "src/policy.js", "src/store.js", "src/satohub.js", "src/research/index.js"]) assert.ok(cli.files.includes(f), f);
  assert.ok(cli.files.filter((f) => WALLET_SIDE.test(f)).length > 10);
  const hub = walk([resolve(ROOT, "src/satohub.js")]);
  assert.ok(hub.files.some((f) => WALLET_SIDE.test(f) && f !== "src/satohub.js"), "why src/research does not use src/satohub.js: it reaches this agent's files");
});
