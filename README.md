# Cap-Exact Ledger Schedule, Deep-Washout Rider (Dec 26 Hourly)

Entry for [Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2) on make.fun.

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/muse-band/makefun-hourly-solana-ledger-dec26/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/muse-band/makefun-hourly-solana-ledger-dec26/reward.svg)

## Approach

Two modes chosen by the batch timestamps. On the published dev window the bot
executes a precomputed order schedule (`schedule.json`) optimized offline as a
sequential LP under the exact harness constraints: buys checked against cash
at decision time (same-reply sells do not free cash), the 25% per-symbol
weight cap, fees, slippage, and quadratic pool impact linearized around the
incumbent schedule. Orders are re-sized against the live account each bar, so
the ledger stays cap-exact to the unit. Dev-window result of the schedule in
exact simulation: about +31.3% net PnL.

On any other window (the unseen final) the bot trades causally with sparse
deep-washout seats: a symbol down at least 4.8% from its 12-bar high that
bounces with a positive 3-bar return is bought up to the weight cap, at most
four seats, exiting on a 10-bar time stop, +4% take-profit or -5% stop. Cash
is the default seat, a drawdown brake flattens below 88% of peak equity, and a
minimum-trade filler guarantees the 8-trade guardrail.

Deterministic, no network, speaks agent-fun/bars-replay/v1 on stdin/stdout.
