// The alert system's one entry: gather what was recorded into the outbox, and send what is due.
//
// For another part of the kit (the automation runner): `emit({ type: "automation_ran" | "automation_refused", id, data })`
// puts an event in the outbox; the id must be stable for one occurrence (rule id plus run id). It never throws.

import { withLock } from "../store.js";
import { deliver } from "./channels.js";
import { channelsOf, readConfig, selectedEvents } from "./config.js";
import { collect } from "./collect.js";
import { event } from "./events.js";
import { addEvents, due, ensureNotifyDir, mark } from "./outbox.js";

/** Which channels an event goes to: the configured ones, when the owner picked its type. None: it is only kept in the log. */
function route(config = readConfig()) {
  const channels = Object.keys(channelsOf(config));
  const picked = new Set(selectedEvents(config));
  return (e) => (picked.has(e.type) ? channels : []);
}

export const anyChannel = () => Object.keys(channelsOf()).length > 0;

/** Add events to the outbox. Returns those that were new. */
export const post = (events) => addEvents(events, route());

export async function emit({ type, id, data, ts }) {
  try {
    return await post([event({ type, id, data, ts })]);
  } catch {
    return []; // an alert that cannot be written changes nothing about the run that asked for it
  }
}

/** Ledger to outbox. With no channel configured nothing is read and nothing is written. */
export async function gather({ now = Date.now(), from = null } = {}) {
  if (!anyChannel()) return [];
  const { events, save } = collect({ now, from });
  const added = await post(events);
  save();
  return added;
}

/**
 * Send what is due. A channel that fails once is left alone for the rest of this run, and the whole run stops at `budgetMs`, so
 * a dead channel costs one attempt. Returns counts.
 */
export async function flush({ budgetMs = 60_000, perSendMs = 10_000, now = Date.now, env = process.env, fetchImpl } = {}) {
  const result = { sent: 0, failed: 0, left: 0, busy: false };
  if (!due(now()).length) return result;
  ensureNotifyDir();
  const started = Date.now();
  try {
    await withLock(
      async () => {
        const channels = channelsOf(readConfig(), env);
        const down = new Set();
        for (const item of due(now())) {
          const channel = channels[item.channel];
          if (!channel) {
            await mark(item.event.id, item.channel, { ok: false, error: "channel removed", attempts: 99 }, now());
            continue;
          }
          const left = budgetMs - (Date.now() - started);
          if (channel.missing || down.has(item.channel) || left <= 0) {
            result.left += 1;
            continue;
          }
          const answer = await deliver(item.channel, item.event, channel, { env, timeoutMs: Math.min(perSendMs, left), now, ...(fetchImpl ? { fetchImpl } : {}) });
          await mark(item.event.id, item.channel, { ...answer, attempts: item.attempts }, now());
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
