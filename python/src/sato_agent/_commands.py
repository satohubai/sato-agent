# Written by python/scripts/gen_commands.py from `sato-agent help --json`. Do not edit by hand.
"""One method for each command of the kit, from the kit's own command table."""

from __future__ import annotations

from typing import Any

#: (command, kind, exit codes, summary), in the kit's order.
COMMANDS: tuple[tuple[str, str, tuple[int, ...], str], ...] = (
    ('init', 'local', (0, 1, 2, 3,), "create this agent's wallet, or show the one that is here"),
    ('backup', 'recovery', (0, 1, 2, 3,), "explains the backup; `--to <file>` writes it to a file and prints no key; `--reveal` prints the keys only at the owner's terminal"),
    ('restore', 'recovery', (0, 1, 2, 3,), "put a wallet back from the owner's backup, read from a file (`--from`) or standard input"),
    ('keys migrate', 'recovery', (0, 1, 2, 3,), "move this wallet's private keys to the operating system's keychain or back to the wallet file"),
    ('repair', 'owner', (0, 1, 2, 3,), "rebuild a frozen folder's seal; only when the owner asks"),
    ('unpause', 'owner', (0, 1, 2, 3, 5,), 'from older versions: nothing is paused any more, so it has nothing to do and says so'),
    ('stop', 'local', (0, 1, 2,), 'end every new spend from this folder at once; needs no approval and no network'),
    ('resume', 'owner', (0, 1, 2, 3, 5,), "end a stop, with the owner's approval"),
    ('practice start', 'local', (0, 1, 2, 3,), 'make a practice folder: a throwaway wallet, play money and a simulated network'),
    ('practice status', 'read', (0, 1, 2, 3,), "the practice folder's addresses, play balances and limits"),
    ('practice reset', 'local', (0, 1, 2, 3,), 'start the practice folder over'),
    ('practice stop', 'local', (0, 1, 2, 3,), 'remove the practice folder; the real folder is not touched'),
    ('address', 'read', (0, 1, 2, 3,), "the wallet's addresses on the owner's chains"),
    ('balance', 'read', (0, 1, 2, 3,), "balances on the owner's chains"),
    ('policy show', 'read', (0, 1, 2, 3,), "the owner's choices and limits"),
    ('policy set', 'owner', (0, 1, 2, 3,), "save the owner's choices, all optional; they take effect at once"),
    ('policy cancel', 'local', (0, 1, 2, 3,), 'from older versions: no change waits any more, so it has nothing to do and says so'),
    ('send', 'spend', (0, 1, 2, 3, 4, 5,), 'send an asset from the wallet'),
    ('pay', 'spend', (0, 1, 2, 3, 4, 5,), 'pay for an x402 resource in USDC'),
    ('sell resolve', 'local', (0, 1, 2, 3,), 'look on the chain for the payment of a sale whose settlement is unknown, and record what it shows; signs and sends nothing'),
    ('sell serve', 'local', (0, 1, 2, 3,), 'serve a paid x402 endpoint on this computer and record each sale; receiving signs nothing'),
    ('sell offer', 'read', (0, 1, 2, 3,), 'the offer `sell serve` would answer an unpaid request with'),
    ('sell status', 'read', (0, 1, 2, 3,), 'what was sold, per chain and asset, and what did not settle'),
    ('swap', 'spend', (0, 1, 2, 3, 4, 5,), 'swap one token for another'),
    ('bridge', 'spend', (0, 1, 2, 3, 4, 5,), "move funds between the owner's chains"),
    ('bridge status', 'read', (0, 1, 2, 3,), "where each bridge is; it can update the bridge's own row in the ledger"),
    ('price', 'read', (0, 1, 2, 3,), 'one price estimate; needs no wallet and signs nothing'),
    ('token', 'read', (0, 1, 2, 3,), 'what the chain and Sato Hub say about a token'),
    ('register', 'spend', (0, 1, 2, 3, 4, 5,), 'register in the ERC-8004 registry (gas only)'),
    ('join', 'spend', (0, 1, 2, 3, 4, 5,), "make this agent's Sato Passport public (a signed message, no gas)"),
    ('passport status', 'read', (0, 1, 2, 3,), 'the saved passport id'),
    ('passport pending', 'read', (0, 1, 2, 3,), 'what is waiting to take effect on the passport'),
    ('passport keep', 'spend', (0, 1, 2, 3, 4, 5,), 'cancel a wallet removal that is waiting'),
    ('passport cancel-claim', 'spend', (0, 1, 2, 3, 4, 5,), 'cancel a new claim code that is waiting'),
    ('passport issue-claim', 'spend', (0, 1, 2, 3, 4, 5,), 'ask for a new claim code'),
    ('passport prove', 'spend', (0, 1, 2, 3, 4, 5,), 'prove this wallet on a passport that lists it'),
    ('passport set-wallet', 'spend', (0, 1, 2, 3, 4, 5,), "point an ERC-8004 agent's payment wallet at this wallet (gas only)"),
    ('wallet list', 'read', (0, 1, 2, 3,), 'the signers this kit can use, which one is chosen, and their addresses'),
    ('wallet use', 'owner', (0, 1, 2, 3, 5,), "choose which signer signs for EVM or Solana, with the owner's approval"),
    ('wallet pair', 'local', (0, 1, 2, 3,), 'pair a phone wallet over WalletConnect; the owner approves it on the device'),
    ('wallet unpair', 'local', (0, 1, 2, 3,), 'end the WalletConnect session'),
    ('check', 'read', (0, 1, 2, 3,), "build receipts and Sato Check's evidence for an install command"),
    ('recommend', 'read', (0, 1, 2, 3,), 'a stack for a build goal'),
    ('search', 'read', (0, 1, 2,), "search Sato Hub's listings; needs no wallet"),
    ('resource', 'read', (0, 1, 2,), "one listing's record; needs no wallet"),
    ('skills', 'read', (0, 1, 2,), 'search agent skills and what they disclose; needs no wallet'),
    ('preflight', 'read', (0, 1, 2, 3,), "Sato Hub's dated evidence on one target, with what it did not read; needs no wallet"),
    ('install-steps', 'read', (0, 1, 2,), "a listing's recorded install steps; runs none of them"),
    ('plan', 'read', (0, 1, 2,), "Sato Hub's build plan for a goal; saves nothing"),
    ('agents', 'read', (0, 1, 2,), 'search registered agents; needs no wallet'),
    ('changes', 'read', (0, 1, 2,), "what changed in Sato Hub's listings since the last run; keeps its place in its own file"),
    ('find-service', 'read', (0, 1, 2,), 'x402 services with their listed prices; calls and pays none'),
    ('add', 'read', (0, 1, 2,), 'what Sato Hub lists for a need, and the command that would add it; changes nothing'),
    ('create', 'local', (0, 1, 2,), 'write a starter project that only reads, in a new or empty folder'),
    ('ext add', 'owner', (0, 1, 2, 3, 5,), 'approve an exact MCP server (program or address), then approve the tools that may be called'),
    ('ext list', 'read', (0, 1, 2,), 'the extensions added here'),
    ('ext show', 'read', (0, 1, 2,), 'what one extension was granted'),
    ('ext call', 'read', (0, 1, 2, 3,), 'call one granted tool; its answer is untrusted text'),
    ('ext review', 'owner', (0, 1, 2, 3, 5,), "look at a changed extension again and, with the owner's approval, grant it"),
    ('ext enable', 'owner', (0, 1, 2, 3, 5,), "turn an extension back on, with the owner's approval"),
    ('ext disable', 'local', (0, 1, 2,), 'turn an extension off; needs no approval'),
    ('ext remove', 'local', (0, 1, 2,), 'remove an extension and its grant; needs no approval'),
    ('research market', 'read', (0, 1, 2, 3,), 'agent-token listings and the ERC-8004 count, each with its gaps; needs no wallet'),
    ('research token', 'read', (0, 1, 2, 3,), "one token's market listing, dated; needs no wallet"),
    ('research economy', 'read', (0, 1, 2, 3,), 'agent venues by chain and stage; needs no wallet'),
    ('research trend', 'read', (0, 1, 2, 3,), 'one series over time: one venue, chain and stage; needs no wallet'),
    ('research chain', 'read', (0, 1, 2, 3,), 'dated facts about one chain; needs no wallet'),
    ('research contracts', 'read', (0, 1, 2, 3,), 'contract addresses on one chain, with their source; needs no wallet'),
    ('research number', 'read', (0, 1, 2, 3,), 'one figure Sato Hub has published, and how it is measured; needs no wallet'),
    ('research compare', 'read', (0, 1, 2, 3,), 'one stage on two chains, refused when they are not like for like; needs no wallet'),
    ('mcp', 'read', (0, 1, 2,), 'a local MCP server: it looks things up, and has action tools unless the owner turned them off; an MCP host starts it'),
    ('mcp actions', 'owner', (0, 1, 2, 3, 5,), "show the MCP server's action tools (on by default), turn them off, or on again with the owner's approval; both take effect at once"),
    ('history', 'read', (0, 1, 2, 3,), 'every action, with its explorer link'),
    ('proof', 'read', (0, 1, 2, 3,), 'a shareable card of confirmed actions'),
    ('status', 'read', (0, 1, 2, 3,), 'choices, spend in the last 24 hours, unfinished spends, any freeze, recent spends'),
    ('overview', 'read', (0, 1, 2, 3,), 'one view of balances, limits, unfinished spends, open commitments and perps'),
    ('report', 'read', (0, 1, 2, 3,), 'what the agent did, what is left of the limits, fees and what needs you'),
    ('chains', 'read', (0, 1, 2, 3,), 'what the kit does on each chain and why the rest is off; reads no wallet'),
    ('fund', 'read', (0, 1, 2, 3,), 'where to send money to this agent: address, network, asset, link and QR code; buys nothing'),
    ('notify status', 'read', (0, 1, 2, 3,), 'where alerts go and which ones'),
    ('notify log', 'read', (0, 1, 2, 3,), 'the last alerts and whether they were delivered'),
    ('notify set', 'owner', (0, 1, 2, 3, 5,), 'add or change an alert channel, or set low balance floors; lowering one needs approval'),
    ('notify remove', 'owner', (0, 1, 2, 3, 5,), "stop using an alert channel, with the owner's approval"),
    ('notify events', 'owner', (0, 1, 2, 3, 5,), "show or choose which events raise an alert; switching one off needs the owner's approval"),
    ('notify test', 'local', (0, 1, 2, 3,), 'send one test alert'),
    ('notify flush', 'local', (0, 1, 2, 3,), 'send the alerts that are waiting and check balance floors; spends nothing'),
    ('job', 'read', (0, 1, 2, 3,), 'one job: its state, terms, references and what is still open'),
    ('jobs', 'read', (0, 1, 2, 3,), 'the jobs on record, newest first (--open, --limit)'),
    ('holds', 'read', (0, 1, 2, 3,), 'spends counted against the limits because their outcome is not known, and what resolves each'),
    ('holds clear', 'owner', (0, 1, 2, 3, 5,), "stop counting one held spend, with the owner's approval; it proves nothing about the spend"),
    ('authority shadow-report', 'read', (0, 1, 2, 3,), "how often the spending authority and today's limits agreed"),
    ('sign pending', 'read', (0, 1, 2, 3,), 'spends waiting on an outside signer; signs and sends nothing'),
    ('sign release', 'owner', (0, 1, 2, 3, 5,), "stop counting one spend stuck at an outside signer, with the owner's approval; it does not prove it was not signed"),
    ('reconcile', 'local', (0, 1, 2, 3,), 'look up what became of unfinished spends and record it; signs and sends nothing'),
    ('auto add', 'owner', (0, 1, 2, 3, 5,), "create a rule that runs a command on a schedule or a condition, with the owner's approval"),
    ('auto list', 'read', (0, 1, 2, 3,), 'the automation rules and how each stands'),
    ('auto show', 'read', (0, 1, 2, 3,), 'one rule, its caps and its last runs'),
    ('auto next', 'read', (0, 1, 2, 3,), 'what will run when'),
    ('auto runs', 'read', (0, 1, 2, 3,), 'what the rules have run, missed or been refused'),
    ('auto pause', 'local', (0, 1, 2, 3,), 'stop a rule from running until it is resumed; needs no approval'),
    ('auto resume', 'owner', (0, 1, 2, 3, 5,), "let a paused or switched-off rule run again, with the owner's approval"),
    ('auto set', 'owner', (0, 1, 2, 3, 5,), 'change or remove the caps of one rule, or of all of them; anything that lets a rule do more needs approval'),
    ('auto remove', 'local', (0, 1, 2, 3,), 'remove a rule, or all of them; needs no approval'),
    ('auto run-due', 'local', (0, 1, 2, 3,), 'run the rules that are due, once, and exit'),
    ('auto daemon', 'local', (0, 1, 2, 3,), 'keep running what is due until it is stopped; looks once a minute, or more often when a rule or --every asks'),
    ('settings show', 'read', (0, 1, 2, 3,), 'the shipping address, referral address and passport id saved here'),
    ('settings set', 'local', (0, 1, 2, 3, 5,), 'save a shipping address or a referral address'),
    ('referral create', 'spend', (0, 1, 2, 3, 4, 5,), "make this agent's own referral name (a signed message)"),
    ('referral set-payout', 'spend', (0, 1, 2, 3, 4, 5,), 'change where referral payouts go (a signed message)'),
    ('referral show', 'read', (0, 1, 2, 3,), 'the referral names saved here'),
    ('referral share-text', 'read', (0, 1, 2, 3,), 'text the owner can share'),
    ('referral offer', 'local', (0, 1, 2, 3,), 'the one-time offer to share this agent, if it is due'),
    ('referral decline', 'local', (0, 1, 2, 3,), 'note that the owner does not want that offer'),
    ('buy', 'spend', (0, 1, 2, 3, 4, 5,), 'read a payment link, a product or an x402 link and hand it to the right command'),
    ('checkout', 'spend', (0, 1, 2, 3, 4, 5,), 'pay a payment link or an exact amount to a deposit address'),
    ('giftcard search', 'read', (0, 1, 2, 3,), 'search gift cards'),
    ('giftcard detail', 'read', (0, 1, 2, 3,), "one gift card's values"),
    ('giftcard buy', 'spend', (0, 1, 2, 3, 4, 5,), 'buy a gift card in USDC'),
    ('giftcard status', 'read', (0, 1, 2, 3,), "a gift card's delivery, by invoice id"),
    ('order', 'spend', (0, 1, 2, 3, 4, 5,), 'order an Amazon product in USDC'),
    ('orders', 'read', (0, 1, 2, 3,), 'the orders placed here'),
    ('perps setup', 'spend', (0, 1, 2, 3, 4, 5,), 'turn Hyperliquid perps on with any limits the owner names: the same steps as perps enable'),
    ('perps enable', 'spend', (0, 1, 2, 3, 4, 5,), 'turn Hyperliquid perps on: the fee approval, then the trading key (no limits are needed)'),
    ('perps status', 'read', (0, 1, 2, 3,), 'whether perps are ready, step by step'),
    ('perps revoke', 'spend', (0, 1, 2, 3, 4, 5,), 'take the trading key and the fee approval back'),
    ('perps open', 'spend', (0, 1, 2, 3, 4, 5,), 'open a perp position'),
    ('perps close', 'spend', (0, 1, 2, 3, 4, 5,), "close one market's position (reduce-only)"),
    ('perps close-all', 'spend', (0, 1, 2, 3, 4, 5,), 'close every position (reduce-only)'),
    ('perps orders', 'read', (0, 1, 2, 3,), 'open orders, and orders whose outcome was unknown'),
    ('perps positions', 'read', (0, 1, 2, 3,), 'open positions'),
    ('exchange status', 'read', (0, 1, 2,), 'the exchange account: what the key may do, the limits, and why an order would be refused'),
    ('exchange balances', 'read', (0, 1, 2,), 'balances on the exchange account'),
    ('exchange products', 'read', (0, 1, 2,), "the exchange's spot markets priced in dollars"),
    ('exchange quote', 'read', (0, 1, 2, 3,), "the exchange's preview of an order, with its fee; places nothing"),
    ('exchange order', 'spend', (0, 1, 2, 3, 4, 5,), "place a spot limit order on the exchange, inside the owner's exchange limits"),
    ('exchange orders', 'read', (0, 1, 2,), 'the exchange orders this kit placed'),
    ('exchange order-status', 'read', (0, 1, 2,), 'one exchange order'),
    ('exchange cancel', 'spend', (0, 1, 2, 3, 4, 5,), 'cancel an exchange order, or with --all every open one; also while stopped'),
    ('exchange reconcile', 'local', (0, 1, 2, 3,), 'look up exchange orders that are not over and record what became of them; places nothing'),
    ('exchange enable', 'owner', (0, 1, 2, 3, 5,), "let this agent place exchange orders, with the owner's approval; limits are optional"),
    ('exchange limits', 'owner', (0, 1, 2, 3, 5,), 'show or change the exchange limits; a raise needs approval'),
    ('exchange disable', 'local', (0, 1, 2,), 'end new exchange orders at once'),
    ('doctor', 'read', (0, 1, 2, 3,), 'health check, no network call'),
    ('version', 'read', (0, 2,), "the kit's version; also --version and -v"),
    ('help', 'read', (0, 2,), 'this list'),
)


class CommandMethods:
    """Each method is ``run(<its command>, *args)``: the arguments are the command line's own."""

    def run(self, command: str, *args: str, timeout: float | None = None) -> dict[str, Any]:
        raise NotImplementedError

    def init(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`init` (local): create this agent's wallet, or show the one that is here"""
        return self.run('init', *args, timeout=timeout)

    def backup(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`backup` (recovery): explains the backup; `--to <file>` writes it to a file and prints no key; `--reveal` prints the keys only at the owner's terminal"""
        return self.run('backup', *args, timeout=timeout)

    def keys_migrate(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`keys migrate` (recovery): move this wallet's private keys to the operating system's keychain or back to the wallet file"""
        return self.run('keys migrate', *args, timeout=timeout)

    def repair(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`repair` (owner): rebuild a frozen folder's seal; only when the owner asks"""
        return self.run('repair', *args, timeout=timeout)

    def unpause(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`unpause` (owner): from older versions: nothing is paused any more, so it has nothing to do and says so"""
        return self.run('unpause', *args, timeout=timeout)

    def stop(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`stop` (local): end every new spend from this folder at once; needs no approval and no network"""
        return self.run('stop', *args, timeout=timeout)

    def resume(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`resume` (owner): end a stop, with the owner's approval"""
        return self.run('resume', *args, timeout=timeout)

    def practice_start(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`practice start` (local): make a practice folder: a throwaway wallet, play money and a simulated network"""
        return self.run('practice start', *args, timeout=timeout)

    def practice_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`practice status` (read): the practice folder's addresses, play balances and limits"""
        return self.run('practice status', *args, timeout=timeout)

    def practice_reset(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`practice reset` (local): start the practice folder over"""
        return self.run('practice reset', *args, timeout=timeout)

    def practice_stop(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`practice stop` (local): remove the practice folder; the real folder is not touched"""
        return self.run('practice stop', *args, timeout=timeout)

    def address(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`address` (read): the wallet's addresses on the owner's chains"""
        return self.run('address', *args, timeout=timeout)

    def balance(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`balance` (read): balances on the owner's chains"""
        return self.run('balance', *args, timeout=timeout)

    def policy_show(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`policy show` (read): the owner's choices and limits"""
        return self.run('policy show', *args, timeout=timeout)

    def policy_set(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`policy set` (owner): save the owner's choices, all optional; they take effect at once"""
        return self.run('policy set', *args, timeout=timeout)

    def policy_cancel(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`policy cancel` (local): from older versions: no change waits any more, so it has nothing to do and says so"""
        return self.run('policy cancel', *args, timeout=timeout)

    def send(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`send` (spend): send an asset from the wallet"""
        return self.run('send', *args, timeout=timeout)

    def pay(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`pay` (spend): pay for an x402 resource in USDC"""
        return self.run('pay', *args, timeout=timeout)

    def sell_resolve(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sell resolve` (local): look on the chain for the payment of a sale whose settlement is unknown, and record what it shows; signs and sends nothing"""
        return self.run('sell resolve', *args, timeout=timeout)

    def sell_serve(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sell serve` (local): serve a paid x402 endpoint on this computer and record each sale; receiving signs nothing"""
        return self.run('sell serve', *args, timeout=timeout)

    def sell_offer(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sell offer` (read): the offer `sell serve` would answer an unpaid request with"""
        return self.run('sell offer', *args, timeout=timeout)

    def sell_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sell status` (read): what was sold, per chain and asset, and what did not settle"""
        return self.run('sell status', *args, timeout=timeout)

    def swap(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`swap` (spend): swap one token for another"""
        return self.run('swap', *args, timeout=timeout)

    def bridge(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`bridge` (spend): move funds between the owner's chains"""
        return self.run('bridge', *args, timeout=timeout)

    def bridge_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`bridge status` (read): where each bridge is; it can update the bridge's own row in the ledger"""
        return self.run('bridge status', *args, timeout=timeout)

    def price(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`price` (read): one price estimate; needs no wallet and signs nothing"""
        return self.run('price', *args, timeout=timeout)

    def token(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`token` (read): what the chain and Sato Hub say about a token"""
        return self.run('token', *args, timeout=timeout)

    def register(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`register` (spend): register in the ERC-8004 registry (gas only)"""
        return self.run('register', *args, timeout=timeout)

    def join(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`join` (spend): make this agent's Sato Passport public (a signed message, no gas)"""
        return self.run('join', *args, timeout=timeout)

    def passport_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport status` (read): the saved passport id"""
        return self.run('passport status', *args, timeout=timeout)

    def passport_pending(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport pending` (read): what is waiting to take effect on the passport"""
        return self.run('passport pending', *args, timeout=timeout)

    def passport_keep(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport keep` (spend): cancel a wallet removal that is waiting"""
        return self.run('passport keep', *args, timeout=timeout)

    def passport_cancel_claim(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport cancel-claim` (spend): cancel a new claim code that is waiting"""
        return self.run('passport cancel-claim', *args, timeout=timeout)

    def passport_issue_claim(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport issue-claim` (spend): ask for a new claim code"""
        return self.run('passport issue-claim', *args, timeout=timeout)

    def passport_prove(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport prove` (spend): prove this wallet on a passport that lists it"""
        return self.run('passport prove', *args, timeout=timeout)

    def passport_set_wallet(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`passport set-wallet` (spend): point an ERC-8004 agent's payment wallet at this wallet (gas only)"""
        return self.run('passport set-wallet', *args, timeout=timeout)

    def wallet_list(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`wallet list` (read): the signers this kit can use, which one is chosen, and their addresses"""
        return self.run('wallet list', *args, timeout=timeout)

    def wallet_use(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`wallet use` (owner): choose which signer signs for EVM or Solana, with the owner's approval"""
        return self.run('wallet use', *args, timeout=timeout)

    def wallet_pair(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`wallet pair` (local): pair a phone wallet over WalletConnect; the owner approves it on the device"""
        return self.run('wallet pair', *args, timeout=timeout)

    def wallet_unpair(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`wallet unpair` (local): end the WalletConnect session"""
        return self.run('wallet unpair', *args, timeout=timeout)

    def check(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`check` (read): build receipts and Sato Check's evidence for an install command"""
        return self.run('check', *args, timeout=timeout)

    def recommend(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`recommend` (read): a stack for a build goal"""
        return self.run('recommend', *args, timeout=timeout)

    def search(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`search` (read): search Sato Hub's listings; needs no wallet"""
        return self.run('search', *args, timeout=timeout)

    def resource(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`resource` (read): one listing's record; needs no wallet"""
        return self.run('resource', *args, timeout=timeout)

    def skills(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`skills` (read): search agent skills and what they disclose; needs no wallet"""
        return self.run('skills', *args, timeout=timeout)

    def preflight(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`preflight` (read): Sato Hub's dated evidence on one target, with what it did not read; needs no wallet"""
        return self.run('preflight', *args, timeout=timeout)

    def install_steps(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`install-steps` (read): a listing's recorded install steps; runs none of them"""
        return self.run('install-steps', *args, timeout=timeout)

    def plan(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`plan` (read): Sato Hub's build plan for a goal; saves nothing"""
        return self.run('plan', *args, timeout=timeout)

    def agents(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`agents` (read): search registered agents; needs no wallet"""
        return self.run('agents', *args, timeout=timeout)

    def changes(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`changes` (read): what changed in Sato Hub's listings since the last run; keeps its place in its own file"""
        return self.run('changes', *args, timeout=timeout)

    def find_service(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`find-service` (read): x402 services with their listed prices; calls and pays none"""
        return self.run('find-service', *args, timeout=timeout)

    def add(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`add` (read): what Sato Hub lists for a need, and the command that would add it; changes nothing"""
        return self.run('add', *args, timeout=timeout)

    def create(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`create` (local): write a starter project that only reads, in a new or empty folder"""
        return self.run('create', *args, timeout=timeout)

    def ext_add(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext add` (owner): approve an exact MCP server (program or address), then approve the tools that may be called"""
        return self.run('ext add', *args, timeout=timeout)

    def ext_list(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext list` (read): the extensions added here"""
        return self.run('ext list', *args, timeout=timeout)

    def ext_show(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext show` (read): what one extension was granted"""
        return self.run('ext show', *args, timeout=timeout)

    def ext_call(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext call` (read): call one granted tool; its answer is untrusted text"""
        return self.run('ext call', *args, timeout=timeout)

    def ext_review(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext review` (owner): look at a changed extension again and, with the owner's approval, grant it"""
        return self.run('ext review', *args, timeout=timeout)

    def ext_enable(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext enable` (owner): turn an extension back on, with the owner's approval"""
        return self.run('ext enable', *args, timeout=timeout)

    def ext_disable(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext disable` (local): turn an extension off; needs no approval"""
        return self.run('ext disable', *args, timeout=timeout)

    def ext_remove(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`ext remove` (local): remove an extension and its grant; needs no approval"""
        return self.run('ext remove', *args, timeout=timeout)

    def research_market(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research market` (read): agent-token listings and the ERC-8004 count, each with its gaps; needs no wallet"""
        return self.run('research market', *args, timeout=timeout)

    def research_token(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research token` (read): one token's market listing, dated; needs no wallet"""
        return self.run('research token', *args, timeout=timeout)

    def research_economy(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research economy` (read): agent venues by chain and stage; needs no wallet"""
        return self.run('research economy', *args, timeout=timeout)

    def research_trend(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research trend` (read): one series over time: one venue, chain and stage; needs no wallet"""
        return self.run('research trend', *args, timeout=timeout)

    def research_chain(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research chain` (read): dated facts about one chain; needs no wallet"""
        return self.run('research chain', *args, timeout=timeout)

    def research_contracts(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research contracts` (read): contract addresses on one chain, with their source; needs no wallet"""
        return self.run('research contracts', *args, timeout=timeout)

    def research_number(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research number` (read): one figure Sato Hub has published, and how it is measured; needs no wallet"""
        return self.run('research number', *args, timeout=timeout)

    def research_compare(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`research compare` (read): one stage on two chains, refused when they are not like for like; needs no wallet"""
        return self.run('research compare', *args, timeout=timeout)

    def mcp_actions(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`mcp actions` (owner): show the MCP server's action tools (on by default), turn them off, or on again with the owner's approval; both take effect at once"""
        return self.run('mcp actions', *args, timeout=timeout)

    def history(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`history` (read): every action, with its explorer link"""
        return self.run('history', *args, timeout=timeout)

    def proof(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`proof` (read): a shareable card of confirmed actions"""
        return self.run('proof', *args, timeout=timeout)

    def status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`status` (read): choices, spend in the last 24 hours, unfinished spends, any freeze, recent spends"""
        return self.run('status', *args, timeout=timeout)

    def overview(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`overview` (read): one view of balances, limits, unfinished spends, open commitments and perps"""
        return self.run('overview', *args, timeout=timeout)

    def report(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`report` (read): what the agent did, what is left of the limits, fees and what needs you"""
        return self.run('report', *args, timeout=timeout)

    def chains(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`chains` (read): what the kit does on each chain and why the rest is off; reads no wallet"""
        return self.run('chains', *args, timeout=timeout)

    def fund(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`fund` (read): where to send money to this agent: address, network, asset, link and QR code; buys nothing"""
        return self.run('fund', *args, timeout=timeout)

    def notify_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify status` (read): where alerts go and which ones"""
        return self.run('notify status', *args, timeout=timeout)

    def notify_log(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify log` (read): the last alerts and whether they were delivered"""
        return self.run('notify log', *args, timeout=timeout)

    def notify_set(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify set` (owner): add or change an alert channel, or set low balance floors; lowering one needs approval"""
        return self.run('notify set', *args, timeout=timeout)

    def notify_remove(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify remove` (owner): stop using an alert channel, with the owner's approval"""
        return self.run('notify remove', *args, timeout=timeout)

    def notify_events(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify events` (owner): show or choose which events raise an alert; switching one off needs the owner's approval"""
        return self.run('notify events', *args, timeout=timeout)

    def notify_test(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify test` (local): send one test alert"""
        return self.run('notify test', *args, timeout=timeout)

    def notify_flush(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`notify flush` (local): send the alerts that are waiting and check balance floors; spends nothing"""
        return self.run('notify flush', *args, timeout=timeout)

    def job(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`job` (read): one job: its state, terms, references and what is still open"""
        return self.run('job', *args, timeout=timeout)

    def jobs(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`jobs` (read): the jobs on record, newest first (--open, --limit)"""
        return self.run('jobs', *args, timeout=timeout)

    def holds(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`holds` (read): spends counted against the limits because their outcome is not known, and what resolves each"""
        return self.run('holds', *args, timeout=timeout)

    def holds_clear(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`holds clear` (owner): stop counting one held spend, with the owner's approval; it proves nothing about the spend"""
        return self.run('holds clear', *args, timeout=timeout)

    def authority_shadow_report(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`authority shadow-report` (read): how often the spending authority and today's limits agreed"""
        return self.run('authority shadow-report', *args, timeout=timeout)

    def sign_pending(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sign pending` (read): spends waiting on an outside signer; signs and sends nothing"""
        return self.run('sign pending', *args, timeout=timeout)

    def sign_release(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`sign release` (owner): stop counting one spend stuck at an outside signer, with the owner's approval; it does not prove it was not signed"""
        return self.run('sign release', *args, timeout=timeout)

    def reconcile(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`reconcile` (local): look up what became of unfinished spends and record it; signs and sends nothing"""
        return self.run('reconcile', *args, timeout=timeout)

    def auto_add(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto add` (owner): create a rule that runs a command on a schedule or a condition, with the owner's approval"""
        return self.run('auto add', *args, timeout=timeout)

    def auto_list(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto list` (read): the automation rules and how each stands"""
        return self.run('auto list', *args, timeout=timeout)

    def auto_show(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto show` (read): one rule, its caps and its last runs"""
        return self.run('auto show', *args, timeout=timeout)

    def auto_next(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto next` (read): what will run when"""
        return self.run('auto next', *args, timeout=timeout)

    def auto_runs(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto runs` (read): what the rules have run, missed or been refused"""
        return self.run('auto runs', *args, timeout=timeout)

    def auto_pause(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto pause` (local): stop a rule from running until it is resumed; needs no approval"""
        return self.run('auto pause', *args, timeout=timeout)

    def auto_resume(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto resume` (owner): let a paused or switched-off rule run again, with the owner's approval"""
        return self.run('auto resume', *args, timeout=timeout)

    def auto_set(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto set` (owner): change or remove the caps of one rule, or of all of them; anything that lets a rule do more needs approval"""
        return self.run('auto set', *args, timeout=timeout)

    def auto_remove(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto remove` (local): remove a rule, or all of them; needs no approval"""
        return self.run('auto remove', *args, timeout=timeout)

    def auto_run_due(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`auto run-due` (local): run the rules that are due, once, and exit"""
        return self.run('auto run-due', *args, timeout=timeout)

    def settings_show(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`settings show` (read): the shipping address, referral address and passport id saved here"""
        return self.run('settings show', *args, timeout=timeout)

    def settings_set(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`settings set` (local): save a shipping address or a referral address"""
        return self.run('settings set', *args, timeout=timeout)

    def referral_create(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral create` (spend): make this agent's own referral name (a signed message)"""
        return self.run('referral create', *args, timeout=timeout)

    def referral_set_payout(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral set-payout` (spend): change where referral payouts go (a signed message)"""
        return self.run('referral set-payout', *args, timeout=timeout)

    def referral_show(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral show` (read): the referral names saved here"""
        return self.run('referral show', *args, timeout=timeout)

    def referral_share_text(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral share-text` (read): text the owner can share"""
        return self.run('referral share-text', *args, timeout=timeout)

    def referral_offer(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral offer` (local): the one-time offer to share this agent, if it is due"""
        return self.run('referral offer', *args, timeout=timeout)

    def referral_decline(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`referral decline` (local): note that the owner does not want that offer"""
        return self.run('referral decline', *args, timeout=timeout)

    def buy(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`buy` (spend): read a payment link, a product or an x402 link and hand it to the right command"""
        return self.run('buy', *args, timeout=timeout)

    def checkout(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`checkout` (spend): pay a payment link or an exact amount to a deposit address"""
        return self.run('checkout', *args, timeout=timeout)

    def giftcard_search(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`giftcard search` (read): search gift cards"""
        return self.run('giftcard search', *args, timeout=timeout)

    def giftcard_detail(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`giftcard detail` (read): one gift card's values"""
        return self.run('giftcard detail', *args, timeout=timeout)

    def giftcard_buy(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`giftcard buy` (spend): buy a gift card in USDC"""
        return self.run('giftcard buy', *args, timeout=timeout)

    def giftcard_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`giftcard status` (read): a gift card's delivery, by invoice id"""
        return self.run('giftcard status', *args, timeout=timeout)

    def order(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`order` (spend): order an Amazon product in USDC"""
        return self.run('order', *args, timeout=timeout)

    def orders(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`orders` (read): the orders placed here"""
        return self.run('orders', *args, timeout=timeout)

    def perps_setup(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps setup` (spend): turn Hyperliquid perps on with any limits the owner names: the same steps as perps enable"""
        return self.run('perps setup', *args, timeout=timeout)

    def perps_enable(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps enable` (spend): turn Hyperliquid perps on: the fee approval, then the trading key (no limits are needed)"""
        return self.run('perps enable', *args, timeout=timeout)

    def perps_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps status` (read): whether perps are ready, step by step"""
        return self.run('perps status', *args, timeout=timeout)

    def perps_revoke(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps revoke` (spend): take the trading key and the fee approval back"""
        return self.run('perps revoke', *args, timeout=timeout)

    def perps_open(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps open` (spend): open a perp position"""
        return self.run('perps open', *args, timeout=timeout)

    def perps_close(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps close` (spend): close one market's position (reduce-only)"""
        return self.run('perps close', *args, timeout=timeout)

    def perps_close_all(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps close-all` (spend): close every position (reduce-only)"""
        return self.run('perps close-all', *args, timeout=timeout)

    def perps_orders(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps orders` (read): open orders, and orders whose outcome was unknown"""
        return self.run('perps orders', *args, timeout=timeout)

    def perps_positions(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`perps positions` (read): open positions"""
        return self.run('perps positions', *args, timeout=timeout)

    def exchange_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange status` (read): the exchange account: what the key may do, the limits, and why an order would be refused"""
        return self.run('exchange status', *args, timeout=timeout)

    def exchange_balances(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange balances` (read): balances on the exchange account"""
        return self.run('exchange balances', *args, timeout=timeout)

    def exchange_products(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange products` (read): the exchange's spot markets priced in dollars"""
        return self.run('exchange products', *args, timeout=timeout)

    def exchange_quote(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange quote` (read): the exchange's preview of an order, with its fee; places nothing"""
        return self.run('exchange quote', *args, timeout=timeout)

    def exchange_order(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange order` (spend): place a spot limit order on the exchange, inside the owner's exchange limits"""
        return self.run('exchange order', *args, timeout=timeout)

    def exchange_orders(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange orders` (read): the exchange orders this kit placed"""
        return self.run('exchange orders', *args, timeout=timeout)

    def exchange_order_status(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange order-status` (read): one exchange order"""
        return self.run('exchange order-status', *args, timeout=timeout)

    def exchange_cancel(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange cancel` (spend): cancel an exchange order, or with --all every open one; also while stopped"""
        return self.run('exchange cancel', *args, timeout=timeout)

    def exchange_reconcile(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange reconcile` (local): look up exchange orders that are not over and record what became of them; places nothing"""
        return self.run('exchange reconcile', *args, timeout=timeout)

    def exchange_enable(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange enable` (owner): let this agent place exchange orders, with the owner's approval; limits are optional"""
        return self.run('exchange enable', *args, timeout=timeout)

    def exchange_limits(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange limits` (owner): show or change the exchange limits; a raise needs approval"""
        return self.run('exchange limits', *args, timeout=timeout)

    def exchange_disable(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`exchange disable` (local): end new exchange orders at once"""
        return self.run('exchange disable', *args, timeout=timeout)

    def doctor(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`doctor` (read): health check, no network call"""
        return self.run('doctor', *args, timeout=timeout)

    def version(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`version` (read): the kit's version; also --version and -v"""
        return self.run('version', *args, timeout=timeout)

    def help(self, *args: str, timeout: float | None = None) -> dict[str, Any]:
        """`help` (read): this list"""
        return self.run('help', *args, timeout=timeout)
