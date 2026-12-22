// Where alerts go and which ones: notify/config.json in the agent's folder, with env vars as the other way to name a destination.
// Secrets (the webhook's signing secret, the Telegram bot token) are read from env vars only and are never written or printed.
// This file is not part of the kit's seal: it changes what is told, never what may be spent.

import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import { UsageError } from "../errors.js";
import { readJson, writePrivate } from "../store.js";
import { clean } from "../text.js";
import { DEFAULT_EVENTS, EVENT_TYPES } from "./events.js";
import { ensureNotifyDir, notifyDir } from "./outbox.js";

export const CHANNELS = Object.freeze(["webhook", "telegram", "command"]);
export const ENV = Object.freeze({
  url: "SATO_AGENT_NOTIFY_WEBHOOK_URL",
  secret: "SATO_AGENT_NOTIFY_WEBHOOK_SECRET",
  token: "SATO_AGENT_NOTIFY_TELEGRAM_TOKEN",
  chat: "SATO_AGENT_NOTIFY_TELEGRAM_CHAT_ID",
});

export const configFile = () => join(notifyDir(), "config.json");

export function readConfig() {
  const c = readJson(configFile()) ?? {};
  return { events: Array.isArray(c.events) ? c.events : null, channels: c.channels ?? {}, floors: c.floors ?? {} };
}

export function writeConfig(c) {
  ensureNotifyDir();
  writePrivate(configFile(), JSON.stringify(c, null, 2) + "\n", { atomic: true });
}

export const selectedEvents = (config) => config.events ?? [...DEFAULT_EVENTS];

export function parseEvents(raw) {
  const text = String(raw).trim();
  if (text === "default") return null;
  if (text === "all") return Object.keys(EVENT_TYPES);
  if (text === "none") return [];
  const names = [...new Set(text.split(",").map((s) => s.trim()).filter(Boolean))];
  const unknown = names.filter((n) => !Object.hasOwn(EVENT_TYPES, n));
  if (unknown.length || !names.length) throw new UsageError(`--set takes default, all, none or a list of: ${Object.keys(EVENT_TYPES).join(", ")}`, "invalid_option_value");
  return names;
}

export function checkUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new UsageError("the webhook needs --url https://... (a full https address)", "invalid_option_value");
  }
  if (url.protocol !== "https:" || url.username || url.password) throw new UsageError("the webhook address must be https, with no user name or password in it", "invalid_option_value");
  return url.href;
}

export function checkChatId(raw) {
  const id = String(raw ?? "").trim();
  if (!/^(-?\d{1,20}|@[A-Za-z0-9_]{3,64})$/.test(id)) throw new UsageError("telegram needs --chat-id <number, or @channelname>", "invalid_option_value");
  return id;
}

export function checkCommand(program, args = []) {
  const path = String(program ?? "");
  let file = false;
  try {
    file = isAbsolute(path) && fs.statSync(path).isFile();
  } catch {
    /* not there */
  }
  if (!file) throw new UsageError("command needs --program <the full path of a program that exists>", "invalid_option_value");
  if (args.length > 20 || args.some((a) => typeof a !== "string" || a.length > 300)) throw new UsageError("command takes at most 20 --arg values of 300 characters each", "invalid_option_value");
  return { program: path, args };
}

/** The webhook's origin: the only part of its address that is ever shown (a path or query often holds a token). */
export function hostOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "(not a URL)";
  }
}

/**
 * The channels that have a destination, saved ones first, then env vars. `missing`: what a channel still needs before it can send.
 */
export function channelsOf(config = readConfig(), env = process.env) {
  const out = {};
  const saved = config.channels;
  const url = saved.webhook?.url ?? env[ENV.url];
  if (url) {
    let problem = null;
    try {
      checkUrl(url);
    } catch (err) {
      problem = err.message;
    }
    out.webhook = { url, source: saved.webhook?.url ? "saved" : "env", missing: problem ?? (env[ENV.secret] ? null : `set ${ENV.secret}`) };
  }
  const chat = saved.telegram?.chat_id ?? env[ENV.chat];
  if (chat) out.telegram = { chat_id: clean(chat, 70), source: saved.telegram?.chat_id ? "saved" : "env", missing: env[ENV.token] ? null : `set ${ENV.token}` };
  if (saved.command?.program) out.command = { program: saved.command.program, args: saved.command.args ?? [], source: "saved", missing: null };
  return out;
}
