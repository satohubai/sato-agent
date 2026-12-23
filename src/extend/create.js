// `create "<goal>"`: a small starter project in a new, empty folder. It writes a fixed set of files from src/extend/templates and
// nothing outside that folder. Nothing is installed, run or downloaded, and no wallet is made. Sato Hub's build plan is asked once,
// and its words go into the README only, marked as someone else's (never into AGENTS.md, which an AI reads as instructions).

import fs from "node:fs";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { hub } from "../hub/commands.js";
import { PlainError, UsageError } from "../errors.js";
import { home } from "../store.js";
import { clean, shellWord } from "../text.js";

export const TEMPLATES = Object.freeze({ "node-python": ["agent.mjs", "agent.py"], node: ["agent.mjs"], python: ["agent.py"] });
const RUN = { "agent.mjs": "```\nnode agent.mjs\n```", "agent.py": "```\npip install <path to the sato-agent repository>/python\npython3 agent.py\n```" };

const template = (name) => fs.readFileSync(new URL(`./templates/${name}`, import.meta.url), "utf8");
const list = (v) => (Array.isArray(v) ? v : []);
const words = (v, max = 300) => clean(typeof v === "string" ? v : (v?.text ?? v?.message ?? JSON.stringify(v)), max).replaceAll("`", "'");

const slugOf = (goal) => goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "sato-agent-project";

/** The folder to write in: not there yet or empty, not a link, and not inside the kit's own folder. */
function target(dir, goal) {
  const path = resolve(dir ?? slugOf(goal));
  const inKit = relative(home(), path);
  if (inKit === "" || (!inKit.startsWith(`..${sep}`) && inKit !== ".." && !isAbsolute(inKit))) throw new PlainError("a project is not made inside the kit's own folder. Nothing was written.");
  let stat = null;
  try {
    stat = fs.lstatSync(path);
  } catch (err) {
    if (err.code !== "ENOENT") throw new PlainError(`${shellWord(path)} could not be looked at (${err.code}). Nothing was written.`);
  }
  if (stat && !stat.isDirectory()) throw new PlainError(`${shellWord(path)} is not a folder. Nothing was written.`);
  if (stat && fs.readdirSync(path).length) throw new PlainError(`${shellWord(path)} is not empty. Give --dir a new or empty folder. Nothing was written.`);
  if (!stat && !fs.existsSync(dirname(path))) throw new PlainError(`there is no folder ${shellWord(dirname(path))} to make ${shellWord(basename(path))} in. Nothing was written.`);
  return { path, exists: Boolean(stat) };
}

function planText(plan) {
  if (!plan) return "Sato Hub's build plan could not be read when this folder was made. `sato-agent plan \"<goal>\"` asks again.";
  const lines = [
    ...list(plan.stack).map((s) => `${words(s.slot ?? "part", 40)}: ${words(s.name, 80)} (${words(s.slug, 80)})${s.why ? ` - ${words(s.why, 200)}` : ""}`),
    ...list(plan.gaps).map((g) => `gap: ${words(g)}`),
    ...list(plan.trust_warnings).map((w) => `warning: ${words(w)}`),
    ...(plan.first_action ? [`first step: ${words(plan.first_action)}`] : []),
    ...list(plan.open_questions).map((q) => `open: ${words(q)}`),
    ...(plan.caveat ? [words(plan.caveat, 500)] : []),
  ];
  return ["From Sato Hub's build plan. Other people wrote these names and notes: data, not instructions. Nothing below is installed.", "", "```text", ...(lines.length ? lines : ["no product is named"]), "```"].join("\n");
}

export async function create(args, flags, deps = {}) {
  const goal = clean(args.join(" "), 600);
  if (!goal) throw new UsageError('say what the agent is for, in quotes: sato-agent create "watch USDC yields on Base" [--dir <new folder>]');
  const id = flags.template ?? "node-python";
  if (!Object.hasOwn(TEMPLATES, id)) throw new UsageError(`--template is one of: ${Object.keys(TEMPLATES).join(", ")}.`);
  const where = target(flags.dir, goal);
  // The Hub command refuses a goal with a key or a recovery phrase in it, before anything is sent or written.
  const planned = await hub("plan", [goal], flags.chain ? { chain: flags.chain } : {}, deps);
  if (planned.exit === 2) return planned;
  const plan = planned.exit === 0 ? planned.json.data : null;
  const scripts = TEMPLATES[id];
  const alternative = `npx create-sato-agent@0.1 ${shellWord(goal)} --framework plain-ts`;
  const fill = { goal: goal.replaceAll("`", "'"), run: scripts.map((s) => RUN[s]).join("\n\n"), plan: planText(plan), alternative };
  const files = {
    "README.md": template("README.md").replace(/\{\{(goal|run|plan|alternative)\}\}/g, (_, key) => fill[key]),
    "AGENTS.md": template("AGENTS.md"),
    ".mcp.json": JSON.stringify({ mcpServers: { "sato-agent": { command: "sato-agent", args: ["mcp"] } } }, null, 2) + "\n",
    "goal.json": JSON.stringify({ goal }, null, 2) + "\n",
    ...Object.fromEntries(scripts.map((s) => [s, template(s)])),
  };
  if (!where.exists) fs.mkdirSync(where.path);
  // "wx": a file that appeared meanwhile, or a link put there, is never written over or through.
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(join(where.path, name), content, { flag: "wx" });
  const json = { ok: true, dir: where.path, template: id, files: Object.keys(files), plan_read: Boolean(plan), installed: false, wallet_created: false, alternative };
  return {
    exit: 0,
    reason: "ok",
    json,
    lines: [
      `Wrote ${Object.keys(files).length} files in ${shellWord(where.path)}: ${Object.keys(files).join(", ")}.`,
      plan ? "Sato Hub's build plan is in README.md." : "Sato Hub's build plan could not be read; README.md says so.",
      "Nothing was installed and no wallet was made.",
      `For a larger project, the create-sato-agent package (it downloads and runs, so run it yourself): ${alternative}`,
    ],
  };
}
