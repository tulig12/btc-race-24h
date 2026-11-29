# btc-race-24h

[![make.fun bounty](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/tulig12/btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/tulig12/btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A trend-rider bot for the make.fun bounty
[btc-race-24h-20261130-0200](https://make.fun/bounty/btc-race-24h-20261130-0200):
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with
$1,000 of paper money — no real money anywhere — racing live for 24 hours.

## How it trades

Bitcoin makes a few real multi-hour moves a day and chops sideways the rest
of the time. The bot waits in cash through the chop, buys a move that is
already underway and confirmed — fast average above slow average, a real
realised return over the last 30 and 120 bars, a strong close, tape actually
moving — then lets the winner run behind a trailing stop and cuts it fast on
a hard stop or a time stop. Long only, one open position, full equity per
trade, every buy at least $100. A full-size round trip costs roughly 26–45
bps in fee, slippage and pool impact, so entries are selective: quality
beats quantity, and one good multi-hour trend is worth more than twenty
tiny scalps.

`main.ts` speaks protocol `agent-fun/bars-replay/v1` (newline-delimited JSON
on stdin/stdout) through the vendored SDK shim in `vendor/`. It is fully
deterministic: no clock, no environment, no randomness — every decision is a
pure function of the bars seen so far.

## Local dev grade

On the frozen 24-hour dev window shipped with the kit (1,440 one-minute
bars), the bot makes **+22.13 USDC net PnL** (1 round trip, 2 trades,
max drawdown 1.18%, fees $0.81). It makes nothing on the falling first half
(it stays flat, correctly) and +17.68 USDC on the rising second half, so the
settings earn on the rising half and lose nothing on the falling one.

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte
- `LICENSE` — MIT
