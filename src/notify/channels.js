// The three ways an alert leaves this computer. Each takes one event and a time limit, and answers {ok} or {ok: false, error}.
// An error is a few words of the kit's own: a request's address holds the bot token or a webhook's path, so no library message is kept.

import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { userAgent } from "../version.js";
import { ENV } from "./config.js";
import { EVENT_TYPES, eventText } from "./events.js";

export const TELEGRAM_API = "https://api.telegram.org";

const body = (e) => ({ id: e.id, ts: e.ts, type: e.type, title: EVENT_TYPES[e.type] ?? "Test alert", data: e.data });

/** v1=hex(HMAC-SHA256(secret, "<timestamp>.<body>")). */
export const signature = (secret, timestamp, text) => `v1=${createHmac("sha256", secret).update(`${timestamp}.${text}`).digest("hex")}`;

const failed = (err) => ({ ok: false, error: err?.name === "TimeoutError" || err?.name === "AbortError" ? "timed out" : "network error" });

async function sendWebhook(event, channel, { env, fetchImpl, timeoutMs, now }) {
  const text = JSON.stringify(body(event));
  const timestamp = String(Math.floor(now() / 1000));
  try {
    const res = await fetchImpl(channel.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        "user-agent": userAgent(env),
        "x-sato-event-id": event.id,
        "x-sato-timestamp": timestamp,
        "x-sato-signature": signature(env[ENV.secret], timestamp, text),
      },
      body: text,
    });
    await res.body?.cancel?.();
    return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return failed(err);
  }
}

/** Bot API `sendMessage` (https://core.telegram.org/bots/api#sendmessage). Plain text: nothing in it is read as markup. */
async function sendTelegram(event, channel, { env, fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(`${TELEGRAM_API}/bot${env[ENV.token]}/sendMessage`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", "user-agent": userAgent(env) },
      body: JSON.stringify({ chat_id: channel.chat_id, text: eventText(event), link_preview_options: { is_disabled: true } }),
    });
    let answer = null;
    try {
      answer = await res.json();
    } catch {
      /* not JSON */
    }
    if (res.ok && answer?.ok === true) return { ok: true };
    const retry = Number(answer?.parameters?.retry_after);
    return { ok: false, error: `HTTP ${res.status}`, ...(Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry * 1000 } : {}) };
  } catch (err) {
    return failed(err);
  }
}

/** The owner's own program: fixed arguments, no shell, a small environment (none of the kit's variables), the event on stdin. */
function sendCommand(event, channel, { env, timeoutMs }) {
  const childEnv = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR", "SystemRoot"].filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      const child = spawn(channel.program, channel.args, { env: childEnv, shell: false, stdio: ["pipe", "ignore", "ignore"] });
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ ok: false, error: "timed out" });
      }, timeoutMs);
      child.on("error", () => finish({ ok: false, error: "could not start" }));
      child.on("close", (code) => finish(code === 0 ? { ok: true } : { ok: false, error: `exit ${code}` }));
      child.stdin.on("error", () => {}); // a program that does not read its input
      child.stdin.end(JSON.stringify(body(event)) + "\n");
    } catch {
      finish({ ok: false, error: "could not start" });
    }
  });
}

const SENDERS = { webhook: sendWebhook, telegram: sendTelegram, command: sendCommand };

export function deliver(name, event, channel, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 3_000, now = Date.now } = {}) {
  return SENDERS[name](event, channel, { env, fetchImpl, timeoutMs, now });
}
