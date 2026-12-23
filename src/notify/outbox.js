// The alert outbox: one append-only file under the agent's folder. A line is an event, or what happened to one delivery of it.
// It is written before anything is sent, so a crash loses nothing; delivery is at least once, and the event id is stable so that a
// receiver can drop a repeat.
//
//   notify/outbox.jsonl   {"type":"event", ...event, "channels":[...], "bound":{name:{"to":digest,"source":"saved"|"env"}}}
//                         {"type":"sent"|"failed"|"gave_up"|"dropped", "event":id, "channel":name, "at":iso, ...}
//
// `bound` is where each channel pointed when the event was queued. It is only ever sent there.

import fs from "node:fs";
import { join } from "node:path";
import { appendLine, home, readLines, withLock } from "../store.js";

export const notifyDir = () => join(home(), "notify");
export const outboxFile = () => join(notifyDir(), "outbox.jsonl");

export const MAX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 6 * 3_600_000;
export const backoffMs = (attempts) => Math.min(2 ** attempts * 60_000, MAX_BACKOFF_MS);

export function ensureNotifyDir() {
  fs.mkdirSync(notifyDir(), { recursive: true, mode: 0o700 });
}

const append = (row) => {
  ensureNotifyDir();
  // A line cut off by a crash must not swallow the next one.
  const file = outboxFile();
  if (fs.existsSync(file)) {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const last = Buffer.alloc(1);
      if (size > 0) fs.readSync(fd, last, 0, 1, size - 1);
      if (size > 0 && last[0] !== 10) fs.appendFileSync(file, "\n");
    } finally {
      fs.closeSync(fd);
    }
  }
  appendLine(file, row);
};

/** Every event in the order it was added, each with what happened per channel. A damaged line is skipped. */
export function readOutbox() {
  const events = new Map();
  for (const row of readLines(outboxFile()).rows) {
    if (row?.type === "event" && typeof row.id === "string") {
      if (!events.has(row.id)) events.set(row.id, { id: row.id, ts: row.ts, type: row.event, data: row.data ?? {}, channels: Object.fromEntries((row.channels ?? []).map((c) => [c, { state: "waiting", attempts: 0, next_at: null, error: null, to: row.bound?.[c]?.to ?? null, source: row.bound?.[c]?.source ?? "saved" }])) });
      continue;
    }
    const e = events.get(row?.event);
    const c = e && Object.hasOwn(e.channels, row.channel) ? e.channels[row.channel] : null;
    if (!c || c.state === "sent") continue;
    if (row.type === "sent") Object.assign(c, { state: "sent", attempts: c.attempts + 1, next_at: null, error: null, at: row.at });
    else if (row.type === "failed") Object.assign(c, { attempts: c.attempts + 1, next_at: row.next_at ?? null, error: row.error ?? null });
    else if (row.type === "gave_up") Object.assign(c, { state: "gave_up", attempts: c.attempts + 1, next_at: null, error: row.error ?? null });
    else if (row.type === "dropped") Object.assign(c, { state: "dropped", next_at: null, error: row.error ?? null });
  }
  return [...events.values()];
}

/** Add the events that are not in the outbox yet. `route(e)`: {channel: {to, source}} it is queued for (none: only kept in the log). */
export async function addEvents(events, route, { waitMs = 5_000 } = {}) {
  if (!events.length) return [];
  ensureNotifyDir();
  return withLock(
    async () => {
      const have = new Set(readOutbox().map((e) => e.id));
      const added = [];
      for (const e of events) {
        if (have.has(e.id)) continue;
        have.add(e.id);
        const bound = route(e);
        append({ type: "event", id: e.id, ts: e.ts, event: e.type, data: e.data, channels: Object.keys(bound), bound });
        added.push(e);
      }
      return added;
    },
    { name: "notify", waitMs },
  );
}

/** Deliveries that are due now, oldest event first. `now` = Infinity: every one still waiting. */
export function due(now = Date.now()) {
  const out = [];
  for (const e of readOutbox()) {
    for (const [channel, c] of Object.entries(e.channels)) {
      if (c.state !== "waiting") continue;
      if (c.next_at && Date.parse(c.next_at) > now) continue;
      out.push({ event: { id: e.id, ts: e.ts, type: e.type, data: e.data }, channel, attempts: c.attempts, to: c.to, source: c.source });
    }
  }
  return out;
}

export async function mark(eventId, channel, result, now = Date.now(), { waitMs = 5_000 } = {}) {
  await withLock(
    async () => {
      const at = new Date(now).toISOString();
      if (result.ok) return append({ type: "sent", event: eventId, channel, at });
      if (result.dropped) return append({ type: "dropped", event: eventId, channel, at, error: result.dropped });
      const attempts = (result.attempts ?? 0) + 1;
      const error = String(result.error ?? "failed").slice(0, 120);
      if (attempts >= MAX_ATTEMPTS) return append({ type: "gave_up", event: eventId, channel, at, error });
      const wait = Math.max(backoffMs(attempts), result.retryAfterMs ?? 0);
      append({ type: "failed", event: eventId, channel, at, error, next_at: new Date(now + Math.min(wait, MAX_BACKOFF_MS)).toISOString() });
    },
    { name: "notify", waitMs },
  );
}
