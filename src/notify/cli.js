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
import { CHANNELS, ENV, channelsOf, checkChatId, checkCommand, checkUrl, hostOf, loadConfig, parseEvents, readConfig, selectedEvents, writeConfig } from "./config.js";
import { DEFAULT_EVENTS, EVENT_TYPES, event, eventText } from "./events.js";
import { anyChannel, dropGone, flush, gather } from "./index.js";
import { readOutbox } from "./outbox.js";

const SUBS = "status|set|remove|events|test|flush|log";
const sha = (s) => createHash("sha256").update(s).digest("hex");

function channelName(name, extra = []) {
  const known = [...CHANNELS, ...extra];
  if (!known.includes(name)) throw new UsageError(`name a channel: ${known.join(", ")}`);
  return name;
}

const CHANGED = "The alert settings were changed outside the kit, so nothing is sent to the destinations saved in them until the owner approves them again (`sato-agent notify set ...`).";
/** Added to an intent when the saved settings do not match their seal: approving it starts them over from this one change. */
const startingOver = (tampered) => (tampered ? { replaces_changed_settings: true } : {});

/**
 * The owner's approval of anything that changes where alerts go or could leave the owner told less, the same one-time code as for
 * the kit's other owner settings. Adding events or raising a floor needs none.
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
async function startFrom(tampered) {
  // The reading position was left where it was while the settings did not match: what happened since then is still to be told.
  if (tampered) return;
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
  const { config, tampered } = loadConfig();
  const channels = Object.entries(channelsOf(config)).map(([n, c]) => shownChannel(n, c));
  const events = selectedEvents(config);
  const counts = { waiting: 0, sent: 0, gave_up: 0, dropped: 0 };
  for (const e of readOutbox()) for (const c of Object.values(e.channels)) counts[c.state] += 1;
  const doc = { channels, events, floors: config.floors, deliveries: counts, settings_changed_outside_kit: Boolean(tampered) };
  const lines = [
    ...(tampered ? [CHANGED] : []),
    channels.length ? "Alert channels:" : "No alert channel is set up. `sato-agent notify set webhook|telegram|command` adds one.",
    ...channels.map((c) => `  ${channelLine(c)}`),
    `Events: ${events.join(", ") || "none"}`,
    ...Object.entries(config.floors).map(([chain, f]) => `Floors on ${chain}: ${[f.gas === undefined ? null : `gas ${f.gas}`, f.stable === undefined ? null : `stablecoin ${f.stable}`].filter(Boolean).join(", ")}`),
    `Deliveries: ${counts.waiting} waiting, ${counts.sent} sent, ${counts.gave_up} given up, ${counts.dropped} dropped`,
  ];
  return out(lines.join("\n"), doc);
}

function parseFloor(raw, flag) {
  if (raw === undefined) return undefined;
  if (raw === "none") return null;
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(raw)) throw new UsageError(`--${flag} takes an amount, or none`, "invalid_option_value");
  return Number(raw);
}

async function setFloors() {
  if (!flags.chain || !isKnownChain(flags.chain)) throw new UsageError(`floors need --chain, one of: ${orList(chainKeys())}`);
  const asked = { gas: parseFloor(flags.gas, "gas"), stable: parseFloor(flags.stable, "stable") };
  if (asked.gas === undefined && asked.stable === undefined) throw new UsageError("floors need --gas <amount|none>, --stable <amount|none>, or both");
  const { config, tampered } = loadConfig();
  const old = config.floors[flags.chain] ?? {};
  const floor = { ...old };
  let lowers = false;
  for (const [k, v] of Object.entries(asked)) {
    if (v === undefined) continue;
    if (old[k] !== undefined && (v === null || v < old[k])) lowers = true;
    if (v === null) delete floor[k];
    else floor[k] = v;
  }
  const floors = { ...config.floors, [flags.chain]: floor };
  if (!Object.keys(floor).length) delete floors[flags.chain];
  if (tampered || JSON.stringify(floors) !== JSON.stringify(config.floors)) {
    if (lowers || tampered) {
      const intent = { cmd: "notify set", channel: "floors", chain: flags.chain, gas: flags.gas ?? null, stable: flags.stable ?? null, ...startingOver(tampered) };
      await ownerApproves(intent, intent);
    }
    writeConfig({ ...loadConfig().config, floors }, { floors });
  }
  return out(`Low balance floors saved for ${flags.chain}. \`sato-agent notify flush\` checks them.`, { floors });
}

async function set(name) {
  channelName(name, ["floors"]);
  if (name === "floors") return setFloors();
  const { config, tampered } = loadConfig();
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
  const unchanged = !tampered && JSON.stringify(config.channels[name]) === JSON.stringify(saved);
  if (!unchanged) {
    intent = { ...intent, ...startingOver(tampered) };
    recorded = { ...recorded, ...startingOver(tampered) };
    await ownerApproves(intent, recorded);
    await startFrom(tampered);
    const now = loadConfig().config;
    writeConfig({ ...now, channels: { ...now.channels, [name]: saved } }, recorded);
    await dropGone();
  }
  const c = shownChannel(name, channelsOf()[name]);
  return out(`${unchanged ? "Already set" : "Saved"}: ${channelLine(c)}\nTry it with \`sato-agent notify test ${name}\`.`, { channel: c, changed: !unchanged });
}

async function remove(name) {
  channelName(name);
  let { config, tampered } = loadConfig();
  const had = Boolean(config.channels[name]);
  if (had) {
    const intent = { cmd: "notify remove", channel: name };
    await ownerApproves(intent, intent);
    await gather(); // what is already recorded is queued for the channels as they were
    config = loadConfig().config;
    delete config.channels[name];
    writeConfig(config, intent);
    await dropGone();
  }
  const still = channelsOf(config)[name];
  const note = still ? `It is still named by an env var (${name === "webhook" ? ENV.url : ENV.chat}), so alerts still go there until that is unset.` : null;
  const line = had ? `Removed ${name}.` : tampered ? CHANGED : `${name} was not saved here.`;
  return out([line, note].filter(Boolean).join(" "), { channel: name, removed: had, still_from_env: Boolean(still) });
}

async function events() {
  let { config, tampered } = loadConfig();
  if (flags.set !== undefined) {
    const names = parseEvents(flags.set);
    const current = selectedEvents(config);
    const next = names ?? [...DEFAULT_EVENTS];
    const drops = current.filter((t) => !next.includes(t));
    if (tampered || JSON.stringify(config.events) !== JSON.stringify(names)) {
      if (tampered || drops.length) {
        const intent = { cmd: "notify events", set: next, switches_off: drops, ...startingOver(tampered) };
        await ownerApproves(intent, intent);
      }
      await gather(); // what is already recorded is queued under the old choice
      config = { ...loadConfig().config, events: names };
      // With nothing to change in what is picked and no seal to write under (before `init`), there is nothing to save.
      if (tampered || drops.length || next.some((t) => !current.includes(t))) writeConfig(config, { events: next });
    }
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
  const lines = [result.busy ? "Another run is sending alerts now." : `Alerts: ${result.sent} sent, ${result.failed} failed, ${result.left} left for later${result.dropped ? `, ${result.dropped} dropped (destination removed)` : ""}.`, ...checks.notes.map((n) => `Note: ${n}.`)];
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
    const where = e.deliveries.map((d) => `${d.channel} ${d.state === "dropped" ? "dropped:" : d.state}${d.error ? (d.state === "dropped" ? ` ${d.error}` : ` (${d.error})`) : ""}`).join(", ") || "not sent (no channel wanted it)";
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
