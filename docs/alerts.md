# Alerts

Alerts tell you what an unattended agent did, so you do not have to watch it. They change nothing: no limit, approval or
spend depends on an alert being sent or read.

## Setting up a channel

Adding or changing a destination needs your approval, the same one-time code as other owner settings: run the command,
read what it asks for, then run it again with `--approve <code>`. Removing a channel needs no approval.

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
| `raise_scheduled`, `raise_effective` | a limit raise was queued, or its wait ended |
| `stopped`, `resumed` | the owner's stop |
| `automation_ran` (off by default), `automation_refused`, `automation_disabled` | automation rules, where the kit has them |
| `sale_settled` | a sale was settled |
| `low_balance` | gas or the stablecoin is below a floor you set; at most once a day each |
| `daily_summary` (off by default) | counts for the last 24 hours |

Balance floors:

```
sato-agent notify set floors --chain base --gas 0.001 --stable 20
sato-agent notify set floors --chain base --gas none
```

Low balances and the daily summary are checked by `sato-agent notify flush`. To get them without running it by hand, run
`notify flush` on a schedule.

## How delivery works

- Alerts are made from what is already recorded (the ledger, the stop, the sales list), after the record is on disk.
- Each one is written to `notify/outbox.jsonl` in the agent's folder before anything is sent.
- Delivery is at least once. A repeat carries the same id.
- A command that can change something tries to send at the end, for a few seconds at most. A dead channel can add that delay to the end of a command; it does not change the command's result or exit code.
- A failed delivery is retried later with growing waits, and given up after 8 attempts. `notify flush` sends what is due; `notify log` shows what happened.
- With no channel set up, nothing is collected, except that refused spends are noted for `sato-agent report`.
- Alerting starts when the first channel is added. Older history is not sent.

## What an alert never holds

No private key, no seed or backup content, no approval code, no API secret or bot token, and no full API response. It can
hold wallet addresses, amounts, chains, transaction links and rule names. A link to a seller or service is cut to its
site name.

## Limits to know about

- `notify/config.json` is not covered by the folder's seal. A program that can write the agent's folder can change where alerts go without an approval. It cannot change what may be spent.
- Removing a channel and turning events off need no approval, so an agent that runs commands can silence alerts.
- A receiver learns what the agent does. Use one you control.

## For code in the kit

`emit({ type, id, data })` in `src/notify/index.js` adds an event to the outbox. The id must be stable for one occurrence.
It never throws. Automation run outcomes are read from `automation-runs.jsonl`, so a runner does not have to call it.
