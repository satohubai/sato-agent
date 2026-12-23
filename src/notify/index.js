// The alert system's one entry: gather what was recorded into the outbox, and send what is due.
//
// For another part of the kit (the automation runner): `emit({ type: "automation_ran" | "automation_refused", id, data })`
// puts an event in the outbox; the id must be stable for one occurrence (rule id plus run id). It never throws.

import { withLock } from "../store.js";
import { deliver } from "./channels.js";
import { channelsOf, destinationOf, loadConfig, selectedEvents } from "./config.js";
import { collect } from "./collect.js";
import { event } from "./events.js";
import { addEvents, due, ensureNotifyDir, mark } from "./outbox.js";

/** In a run whose whole budget is under this, a send that times out is not counted as the channel's failure. */
const FULL_SEND_MS = 10_000;

/** Which channels an event goes to, and where each points now: the configured ones, when the owner picked its type. */
function route() {
  const { config } = loadConfig();
  const bound = Object.fromEntries(Object.entries(channelsOf(config)).map(([name, c]) => [name, { to: destinationOf(name, c), source: c.source }]));
  const picked = new Set(selectedEvents(config));
  return (e) => (picked.has(e.type) ? bound : {});
}

export const anyChannel = () => Object.keys(channelsOf()).length > 0;

/** Add events to the outbox. Returns those that were new. */
export const post = (events, options) => addEvents(events, route(), options);

export async function emit({ type, id, data, ts }) {
  try {
    return await post([event({ type, id, data, ts })]);
  } catch {
    return []; // an alert that cannot be written changes nothing about the run that asked for it
  }
}

/**
 * Ledger to outbox. With no channel configured nothing is read and nothing is written. While the saved settings do not match their
 * seal the reading position is not moved, so what happened is queued once the owner has approved the destinations again.
 */
export async function gather({ now = Date.now(), from = null, waitMs } = {}) {
  if (loadConfig().tampered || !anyChannel()) return [];
  const { events, save } = collect({ now, from });
  const added = await post(events, { waitMs });
  save();
  return added;
}

/**
 * What to do with one waiting delivery: "send" to exactly the destination it was queued for, "drop" when a change the owner
 * approved took that destination away, else "hold" (the settings cannot be read, or an env var that named it is not set this run).
 */
function fate(item, channel, tampered) {
  if (channel && destinationOf(item.channel, channel) === item.to) return "send";
  if (channel?.source === "saved") return "drop";
  return item.source === "saved" && !tampered ? "drop" : "hold";
}

const DROPPED = "destination removed";

/** After an approved change: mark what was waiting for a destination that is gone. Sends nothing. */
export async function dropGone(env = process.env) {
  const { config, tampered } = loadConfig();
  const channels = channelsOf(config, env);
  let dropped = 0;
  for (const item of due(Infinity)) {
    if (fate(item, channels[item.channel], tampered) !== "drop") continue;
    await mark(item.event.id, item.channel, { dropped: DROPPED });
    dropped += 1;
  }
  return dropped;
}

/**
 * Send what is due. A channel that fails once is left alone for the rest of this run, and the whole run stops at `budgetMs`, so
 * a dead channel costs one attempt. Returns counts.
 */
export async function flush({ budgetMs = 60_000, perSendMs = FULL_SEND_MS, lockWaitMs, now = Date.now, env = process.env, fetchImpl } = {}) {
  const result = { sent: 0, failed: 0, left: 0, dropped: 0, busy: false };
  if (!due(now()).length) return result;
  ensureNotifyDir();
  const started = Date.now();
  try {
    await withLock(
      async () => {
        const { config, tampered } = loadConfig();
        const channels = channelsOf(config, env);
        const down = new Set();
        for (const item of due(now())) {
          const channel = channels[item.channel];
          const what = fate(item, channel, tampered);
          if (what === "drop") {
            await mark(item.event.id, item.channel, { dropped: DROPPED }, now(), { waitMs: lockWaitMs });
            result.dropped += 1;
            continue;
          }
          const left = budgetMs - (Date.now() - started);
          if (what === "hold" || channel.missing || down.has(item.channel) || left <= 0) {
            result.left += 1;
            continue;
          }
          const timeoutMs = Math.max(1, Math.min(perSendMs, left));
          const answer = await deliver(item.channel, item.event, channel, { env, timeoutMs, now, ...(fetchImpl ? { fetchImpl } : {}) });
          // Cut off because this run had little time, not because the channel failed: nothing is counted against it.
          if (!answer.ok && answer.error === "timed out" && budgetMs < FULL_SEND_MS) {
            result.left += 1;
            down.add(item.channel);
            continue;
          }
          await mark(item.event.id, item.channel, { ...answer, attempts: item.attempts }, now(), { waitMs: lockWaitMs });
          if (answer.ok) result.sent += 1;
          else {
            result.failed += 1;
            down.add(item.channel);
          }
        }
      },
      { name: "notify-send", waitMs: 200 },
    );
  } catch (err) {
    if (err?.lock !== "notify-send") throw err;
    result.busy = true; // another run is sending
  }
  return result;
}
