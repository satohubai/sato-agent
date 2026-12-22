// `sato-agent notify ...`: where alerts go, which ones, and sending what is waiting.

import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { consumeApproval, requestApproval } from "../approvals.js";
import { chainKeys, isKnownChain, orList } from "../chains.js";
import { flags, out } from "../cli/io.js";
import { NeedsApproval, PlainError, Refused, UsageError } from "../errors.js";
import { clean } from "../text.js";
import { deliver } from "./channels.js";
import { runChecks } from "./checks.js";
import { collect, cursorFile } from "./collect.js";
import { CHANNELS, ENV, channelsOf, checkChatId, checkCommand, checkUrl, hostOf, parseEvents, readConfig, selectedEvents, writeConfig } from "./config.js";
import { EVENT_TYPES, event, eventText } from "./events.js";
import { anyChannel, flush, gather } from "./index.js";
import { readOutbox } from "./outbox.js";

const SUBS = "status|set|remove|events|test|flush|log";
const sha = (s) => createHash("sha256").update(s).digest("hex");

function channelName(name, extra = []) {
  const known = [...CHANNELS, ...extra];
  if (!known.includes(name)) throw new UsageError(`name a channel: ${known.join(", ")}`);
  return name;
}

/**
 * The owner's approval of a destination that is added or changed, the same one-time code as for the kit's other owner settings.
 * `intent` is what the owner reads; `recorded` is what the ledger keeps of it (no webhook path, no program arguments).
 */
async function ownerApproves(intent, recorded) {
  if (!flags.approve) throw new NeedsApproval(intent, await requestApproval(intent, { ledgerIntent: recorded }));
  await consumeApproval(flags.approve, intent).catch((e) => {
    if (e instanceof Refused) throw e;
    throw new PlainError(e.message);
  });
}

/**
 * Before a destination changes: what is waiting goes to the channels that were there. With none there was nothing to tell, so
 * alerting begins here and what was recorded before this moment is never sent.
 */
async function startFrom() {
  if (anyChannel()) return void (await gather());
  rmSync(cursorFile(), { force: true });
  collect().save();
}

const shownChannel = (name, c) => ({
  channel: name,
  ...(name === "webhook" ? { host: hostOf(c.url) } : name === "telegram" ? { chat_id: c.chat_id } : { program: clean(c.program, 200), args: c.args.length }),
  source: c.source,
  ready: !c.missing,
  ...(c.missing ? { missing: clean(c.missing, 160) } : {}),
});
const channelLine = (c) => `${c.channel}: ${c.host ?? c.chat_id ?? c.program} (${c.source})${c.ready ? "" : `, cannot send yet: ${c.missing}`}`;

function status() {
  const config = readConfig();
  const channels = Object.entries(channelsOf(config)).map(([n, c]) => shownChannel(n, c));
  const events = selectedEvents(config);
  const counts = { waiting: 0, sent: 0, gave_up: 0 };
  for (const e of readOutbox()) for (const c of Object.values(e.channels)) counts[c.state] += 1;
  const doc = { channels, events, floors: config.floors, deliveries: counts };
  const lines = [
    channels.length ? "Alert channels:" : "No alert channel is set up. `sato-agent notify set webhook|telegram|command` adds one.",
    ...channels.map((c) => `  ${channelLine(c)}`),
    `Events: ${events.join(", ") || "none"}`,
    ...Object.entries(config.floors).map(([chain, f]) => `Floors on ${chain}: ${[f.gas === undefined ? null : `gas ${f.gas}`, f.stable === undefined ? null : `stablecoin ${f.stable}`].filter(Boolean).join(", ")}`),
    `Deliveries: ${counts.waiting} waiting, ${counts.sent} sent, ${counts.gave_up} given up`,
  ];
  return out(lines.join("\n"), doc);
}

function parseFloor(raw, flag) {
  if (raw === undefined) return undefined;
  if (raw === "none") return null;
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(raw)) throw new UsageError(`--${flag} takes an amount, or none`, "invalid_option_value");
  return Number(raw);
}

function setFloors(config) {
  if (!flags.chain || !isKnownChain(flags.chain)) throw new UsageError(`floors need --chain, one of: ${orList(chainKeys())}`);
  const gas = parseFloor(flags.gas, "gas");
  const stable = parseFloor(flags.stable, "stable");
  if (gas === undefined && stable === undefined) throw new UsageError("floors need --gas <amount|none>, --stable <amount|none>, or both");
  const floor = { ...(config.floors[flags.chain] ?? {}) };
  for (const [k, v] of Object.entries({ gas, stable })) {
    if (v === null) delete floor[k];
    else if (v !== undefined) floor[k] = v;
  }
  const floors = { ...config.floors, [flags.chain]: floor };
  if (!Object.keys(floor).length) delete floors[flags.chain];
  writeConfig({ ...config, floors });
  return out(`Low balance floors saved for ${flags.chain}. \`sato-agent notify flush\` checks them.`, { floors });
}

async function set(name) {
  channelName(name, ["floors"]);
  const config = readConfig();
  if (name === "floors") return setFloors(config);
  let saved;
  let intent;
  let recorded;
  if (name === "webhook") {
    const url = checkUrl(flags.url);
    saved = { url };
    intent = { cmd: "notify set", channel: name, url_host: hostOf(url), url_sha256: sha(url) };
    recorded = intent;
  } else if (name === "telegram") {
    saved = { chat_id: checkChatId(flags["chat-id"]) };
    intent = { cmd: "notify set", channel: name, ...saved };
    recorded = intent;
  } else {
    saved = checkCommand(flags.program, flags.arg ?? []);
    intent = { cmd: "notify set", channel: name, program: saved.program, args: saved.args };
    recorded = { cmd: "notify set", channel: name, program: saved.program, args_sha256: sha(JSON.stringify(saved.args)) };
  }
  const unchanged = JSON.stringify(config.channels[name]) === JSON.stringify(saved);
  if (!unchanged) {
    await ownerApproves(intent, recorded);
    await startFrom();
    writeConfig({ ...readConfig(), channels: { ...readConfig().channels, [name]: saved } });
  }
  const c = shownChannel(name, channelsOf()[name]);
  return out(`${unchanged ? "Already set" : "Saved"}: ${channelLine(c)}\nTry it with \`sato-agent notify test ${name}\`.`, { channel: c, changed: !unchanged });
}

function remove(name) {
  channelName(name);
  const config = readConfig();
  const had = Boolean(config.channels[name]);
  if (had) {
    delete config.channels[name];
    writeConfig(config);
  }
  const still = channelsOf(config)[name];
  const note = still ? `It is still named by an env var (${name === "webhook" ? ENV.url : ENV.chat}), so alerts still go there until that is unset.` : null;
  return out([had ? `Removed ${name}.` : `${name} was not saved here.`, note].filter(Boolean).join(" "), { channel: name, removed: had, still_from_env: Boolean(still) });
}

function events() {
  let config = readConfig();
  if (flags.set !== undefined) {
    const names = parseEvents(flags.set);
    config = { ...config, events: names };
    writeConfig(config);
  }
  const picked = selectedEvents(config);
  const list = Object.entries(EVENT_TYPES).map(([type, title]) => ({ type, title, on: picked.includes(type) }));
  return out(list.map((e) => `${e.on ? "on " : "off"}  ${e.type}  ${e.title}`).join("\n"), { events: list });
}

async function test(name) {
  channelName(name);
  const channel = channelsOf()[name];
  if (!channel) throw new PlainError(`${name} is not set up. \`sato-agent notify set ${name}\` adds it.`);
  if (channel.missing) throw new PlainError(`${name} cannot send yet: ${channel.missing}`);
  const e = event({ id: `test:${randomUUID()}`, type: "test", data: { what: "A test alert from your Sato Agent." } });
  const answer = await deliver(name, e, channel, { timeoutMs: 10_000 });
  if (!answer.ok) throw new PlainError(`the test alert was not delivered on ${name}: ${answer.error}`);
  return out(`Test alert delivered on ${name}.`, { channel: name, delivered: true, event_id: e.id });
}

async function send() {
  await gather();
  const checks = Object.keys(channelsOf()).length ? await runChecks(readConfig()) : { added: 0, notes: [] };
  const result = await flush();
  const lines = [result.busy ? "Another run is sending alerts now." : `Alerts: ${result.sent} sent, ${result.failed} failed, ${result.left} left for later.`, ...checks.notes.map((n) => `Note: ${n}.`)];
  return out(lines.join("\n"), { ...result, notes: checks.notes });
}

function log() {
  const all = readOutbox();
  const shown = all.slice(-50).map((e) => ({
    id: e.id,
    ts: e.ts,
    type: e.type,
    data: e.data,
    deliveries: Object.entries(e.channels).map(([channel, c]) => ({ channel, state: c.state, attempts: c.attempts, ...(c.error ? { error: c.error } : {}), ...(c.next_at ? { next_at: c.next_at } : {}) })),
  }));
  const text = shown.map((e) => {
    const where = e.deliveries.map((d) => `${d.channel} ${d.state}${d.error ? ` (${d.error})` : ""}`).join(", ") || "not sent (no channel wanted it)";
    return `${eventText(e).split("\n").join(" | ")} | ${where}`;
  });
  return out(text.join("\n") || "No alerts yet.", { total: all.length, events: shown });
}

export async function main(command, args) {
  switch (command) {
    case "notify": {
      const sub = args[0];
      if (sub === "status") return status();
      if (sub === "set") return set(args[1]);
      if (sub === "remove") return remove(args[1]);
      if (sub === "events") return events();
      if (sub === "test") return test(args[1]);
      if (sub === "flush") return send();
      if (sub === "log") return log();
      throw new UsageError(`usage: sato-agent notify ${SUBS}`);
    }
  }
}
