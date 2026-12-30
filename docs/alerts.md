# Alerts

Alerts tell you what an unattended agent did, so you do not have to watch it. They change nothing: no limit, approval or
spend depends on an alert being sent or read.

## What needs your approval

The agent must not be able to silence its own alerts. These need your approval, the same one-time code as other owner
settings (run the command, read what it asks for, then run it again with `--approve <code>`):

- adding or changing a destination;
- removing a channel;
- switching an event off;
- lowering or removing a balance floor.

Switching events on, adding or raising a floor, `notify status`, `log`, `test` and `flush` need none.

Set alerts up after `sato-agent init`: the settings are saved under the folder's seal.

## Setting up a channel

### Webhook

```
export SATO_AGENT_NOTIFY_WEBHOOK_SECRET=<a long random string you choose>
sato-agent notify set webhook --url https://example.com/hooks/agent
```

Each alert is an HTTPS `POST` with JSON `{ id, ts, type, title, data }` and these headers:

| Header | Value |
|---|---|
| `x-sato-event-id` | the alert's id; the same on a retry |
| `x-sato-timestamp` | seconds since 1970 when it was sent |
| `x-sato-signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<body>` with your secret |

Your receiver should check the signature and the age of the timestamp, and ignore an id it has already handled.

### Telegram

Make your own bot with Telegram's BotFather, send it a message, and find the chat id.

```
export SATO_AGENT_NOTIFY_TELEGRAM_TOKEN=<your bot's token>
sato-agent notify set telegram --chat-id 123456789
```

The token is read from the env var only. It is never saved or printed. Messages are plain text.

### Your own command (email, ntfy, anything else)

```
sato-agent notify set command --program /usr/local/bin/my-alert --arg --urgent
```

The program is run directly (no shell) with those arguments. The alert is on its standard input as JSON. It gets only
`PATH`, `HOME`, `LANG` and `TMPDIR` from the environment, none of the kit's variables. Exit code 0 means delivered.

### Env vars instead of `notify set`

`SATO_AGENT_NOTIFY_WEBHOOK_URL` and `SATO_AGENT_NOTIFY_TELEGRAM_CHAT_ID` name a destination without a saved setting.
A saved destination wins over an env var. Whoever can set the agent's environment can name a destination this way.

Then check it:

```
sato-agent notify test webhook
sato-agent notify status
```

## Which events

```
sato-agent notify events                                  # list, and which are on
sato-agent notify events --set spend_completed,spend_refused,needs_owner
sato-agent notify events --set default|all|none
```

| Event | When |
|---|---|
| `spend_completed`, `spend_failed` | a spend or perps fill was recorded as done or failed |
| `spend_refused` | a spend command was refused, with the rule |
| `needs_owner` | an approval was asked for. The alert gives a reference, never the code |
| `spend_unknown` | the outcome is not known; it stays counted against the limits |
| `raise_effective` | a change that lets the agent do more was made (exchange limits too). `raise_scheduled` is still accepted and is no longer sent |
| `stopped`, `resumed` | the owner's stop |
| `automation_ran` (add it with `--set`; not in `default`), `automation_refused`, `automation_disabled` | automation rules, where the kit has them |
| `sale_settled` | a sale was settled |
| `exchange_order_placed`, `exchange_order_filled`, `exchange_order_cancelled` | an exchange order was taken, filled, or cancelled or expired |
| `extension_granted`, `extension_disabled_changed` | an extension's tools were selected, or an extension was turned off, stopped because it changed, or set aside |
| `low_balance` | gas or the stablecoin is below a floor you set; at most once a day each |
| `daily_summary` (add it with `--set`; not in `default`) | counts for the last 24 hours |

Balance floors:

```
sato-agent notify set floors --chain base --gas 0.001 --stable 20
sato-agent notify set floors --chain base --gas none
```

Low balances and the daily summary are checked by `sato-agent notify flush`.

A fill or cancel on the exchange is alerted when the kit records it, which it does when it looks: `sato-agent exchange
reconcile`, the next exchange order, or a cancel. To hear of a fill soon, run `exchange reconcile` on a schedule too.

## How delivery works

**What guarantees delivery is `sato-agent notify flush`, run on a schedule (cron or a daemon).** For example, every five
minutes:

```
*/5 * * * * sato-agent notify flush >/dev/null 2>&1
```

Give the schedule the same env vars (secret, token, `SATO_AGENT_HOME` if you use it). The attempt at the end of a command
is only a short first try.

- Alerts are made from what is already recorded (the ledger, the stop, the sales list), after the record is on disk.
- Each one is written to `notify/outbox.jsonl` in the agent's folder before anything is sent.
- Delivery is at least once. A repeat carries the same id.
- A command that can change something tries to send at the end, for 1.5 seconds in all. What is not sent by then stays in the outbox, and a send cut off by that short time is not counted against the channel. It does not change the command's result or exit code.
- A failed delivery is retried later with growing waits, and given up after 8 attempts. `notify flush` sends what is due; `notify log` shows what happened.
- A waiting alert is only ever sent to the destination it was queued for. If you change or remove that destination, it is marked `dropped: destination removed` and stays in `notify log`; it is never sent to the new one. One queued for a destination named by an env var waits until a run has that same value again.
- With no channel set up, nothing is collected, except that refused spends are noted for `sato-agent report`.
- Alerting starts when the first channel is added. Older history is not sent.

## What an alert never holds

No private key, no seed or backup content, no approval code, no API secret or bot token, and no full API response. It can
hold wallet addresses, amounts, chains, transaction links and rule names. A link to a seller or service is cut to its
site name.

## A settings file changed by hand

`notify/config.json` is under the folder's seal, like the other owner settings. If it does not match (edited, deleted or
written by something else), none of it is used: nothing is sent to the destinations saved in it, commands say so on
stderr (all but `help`, `price`, `research` and `mcp`, and commands turned away before they run), and `notify status` says so too. What happens meanwhile is not lost: it is queued once you approve the
destinations again (`sato-agent notify set ...`), which starts the settings over from that one change. Spending is not
affected. `sato-agent repair` keeps the digest; it does not accept an edited file.

## Limits to know about

- The seal catches a hand edit, not a program that rewrites both the file and the seal.
- A program that can write the agent's folder can still delete `notify/outbox.jsonl` or damage the settings. Damaging them holds back alerts to saved destinations; you hear of it only if you look at `notify status` or a command's stderr. If silence matters to you, turn on `daily_summary` and treat a missing day as a warning.
- A destination named only by an env var is as protected as the agent's environment. Save it with `notify set` to bind it.
- Refusals that happen while the settings file does not match are only alerted to a destination named by an env var.
- A receiver learns what the agent does. Use one you control.

## For code in the kit

`emit({ type, id, data })` in `src/notify/index.js` adds an event to the outbox. The id must be stable for one occurrence.
It never throws. Automation run outcomes are read from `automation-runs.jsonl`, so a runner does not have to call it.
