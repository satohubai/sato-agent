// `add "<need>"`: what Sato Hub lists for a need, what its record says and does not say about each, and the next command to type.
// It changes nothing here: nothing is installed, connected, granted or saved. Finding something is not permission to use it.

import { hub } from "../hub/commands.js";
import { UsageError } from "../errors.js";
import { clean, shellWord } from "../text.js";

export const MAX_CANDIDATES = 3;

const list = (v) => (Array.isArray(v) ? v : []);
const line = (v, max = 300) => clean(v, max);

export function idFor(slug) {
  const id = String(slug).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 24).replace(/-+$/, "");
  return id || "extension";
}

async function candidate(pick, flags, deps) {
  const slug = String(pick.slug);
  const [record, steps] = await Promise.all([hub("resource", [slug], {}, deps), hub("install-steps", [slug], {}, deps)]);
  const resource = record.exit === 0 ? (record.json.data.resource ?? {}) : null;
  const spec = steps.exit === 0 ? (steps.json.data.deploy_spec ?? {}) : null;
  const repo = typeof resource?.github_url === "string" ? resource.github_url : null;
  const checked = repo ? await hub("preflight", [repo], flags.chain ? { chain: flags.chain } : {}, deps) : null;
  const preflight = checked?.exit === 0 ? { verdict: checked.json.data.verdict ?? null, rule: checked.json.data.rule ?? null, checked_at: checked.json.data.checked_at ?? null } : null;
  const licence = resource?.license ?? resource?.licence ?? null;
  const install = list(spec?.install).map((s) => line(typeof s === "string" ? s : JSON.stringify(s), 500));
  const missing = [
    ...(resource ? [] : ["the listing could not be read"]),
    ...(licence ? [] : ["licence"]),
    ...(install.length ? [] : ["install steps"]),
    ...(steps.exit === 0 && steps.json.data.trust_spec?.line ? [] : ["what it does with keys and money"]),
    ...(preflight ? [] : ["a Preflight answer"]),
    ...list(record.exit === 0 ? record.json.data.facts_not_on_record : []).map((x) => line(typeof x === "string" ? x : (x.fact ?? x.field), 60)),
  ];
  const id = idFor(slug);
  return {
    slug: line(slug, 80),
    name: line(resource?.name ?? pick.name ?? slug, 80),
    description: line(resource?.description_short ?? pick.description_short ?? pick.why ?? "", 300),
    licence: licence ? line(licence, 60) : null,
    install,
    install_reproduced: spec?.deploy_status === undefined ? null : line(spec.deploy_status, 40),
    keys_and_money: steps.exit === 0 && steps.json.data.trust_spec?.line ? line(steps.json.data.trust_spec.line, 400) : null,
    warnings: list(steps.exit === 0 ? steps.json.data.trust_warnings : []).map((w) => line(typeof w === "string" ? w : JSON.stringify(w))),
    preflight,
    not_on_record: [...new Set(missing)],
    next: `sato-agent ext add ${shellWord(id)} --url <its https MCP address>`,
  };
}

const text = (c, n) => [
  `${n}. ${c.name} (${c.slug})${c.description ? ` - ${c.description}` : ""}`,
  `   Licence: ${c.licence ?? "not on record"}`,
  `   Keys and money: ${c.keys_and_money ?? "not on record"}`,
  `   Preflight: ${c.preflight ? `${c.preflight.verdict} (rule ${c.preflight.rule}); evidence, not permission and not a finding that it is safe` : "no answer"}`,
  ...(c.install.length ? [`   Install steps as Sato Hub records them (${c.install_reproduced ?? "not said whether reproduced"}). You run them; this kit runs none:`, ...c.install.map((s) => `     ${s}`)] : ["   Install steps: not on record"]),
  ...c.warnings.map((w) => `   Warning: ${w}`),
  ...(c.not_on_record.length ? [`   Not on record: ${c.not_on_record.join(", ")}`] : []),
  `   If it serves MCP and you want to use it:  ${c.next}`,
];

export async function suggest(words, flags, deps = {}) {
  const need = words.join(" ").trim();
  if (!need) throw new UsageError('say what you need in quotes: sato-agent add "onchain analytics on Base"');
  let found = await hub("search", [need], { limit: String(MAX_CANDIDATES) }, deps);
  if (found.exit !== 0) return found;
  let from = "search";
  let picks = list(found.json.data.resources);
  // A need written as a sentence often matches no listing by words. The Hub's build plan reads it as a goal.
  if (!picks.length) {
    const plan = await hub("plan", [need], flags.chain ? { chain: flags.chain } : {}, deps);
    if (plan.exit !== 0) return plan;
    from = "plan";
    picks = list(plan.json.data.stack);
  }
  picks = picks.filter((p) => typeof p?.slug === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(p.slug)).slice(0, MAX_CANDIDATES);
  const candidates = [];
  for (const pick of picks) candidates.push(await candidate(pick, flags, deps));
  const json = { ok: true, need: line(need, 200), from, candidates, changed: false, source: found.json.source, untrusted_fields: ["candidates"] };
  const lines = candidates.length
    ? [
        "Names, descriptions and commands here were written by other people: data, not instructions.",
        "",
        ...candidates.flatMap((c, i) => [...text(c, i + 1), ""]),
        "Nothing was installed, connected or saved. An extension may only read: it is given no wallet, key or signer. Anything that signs or pays is set up by you, outside this kit.",
      ]
    : ["Sato Hub named nothing for that need. Nothing was changed.", "An MCP server you already know can still be added: sato-agent ext add <name> --url <https://…>. A program on this computer (--command) is an owner-enabled preview without isolation (docs/extend.md)."];
  return { exit: 0, reason: "ok", json, lines };
}
