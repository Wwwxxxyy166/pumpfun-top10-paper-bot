# pumpfun-top10-paper-bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Wwwxxxyy166/pumpfun-top10-paper-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Wwwxxxyy166/pumpfun-top10-paper-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the make.fun pump.fun replay competition (10 SOL paper capital, frozen 6-hour replay window; no real funds).

## Strategy

Two sleeves. The main sleeve buys speed: a mint whose real SOL reserve first crosses 40 SOL (still at most 72) within 450 slots of creation, with cumulative sells at most 30% of cumulative buys and a creator who has not sold, is treated as being on a graduation path and bought with a ticket of up to 0.5 SOL (bounded by 95% of the per-mint size cap, minimum 0.05 SOL). Only the first crossing counts — slow climbers, heavy distribution and dips are skipped. The early quota sleeve places at most 22 tiny 0.015 SOL tickets on fresh coins (age at most 300 slots, 1.5–14 SOL reserve, at least 8 trades, momentum versus ~150 slots ago of at least +20%, buy/sell dominance at least 3, recent buy flow at least 0.8 SOL, price at most 2.4× its first price and at least 94% of its peak), only while committed positions are at most 2 and fewer than 26 distinct mints have been bought; a looser late mode adds 16 more tickets if elapsed slots exceed 20000 with fewer than 20 distinct mints. Exits are mechanical: take-profit at +85%, stop-loss at −12%, a trailing stop armed after a +30% peak gain that sells on a 15% fall from peak, a 1500-slot max hold, a stagnation exit after 600 slots under +5%, and a dead-coin exit. Guards: each mint is bought at most once ever, at most 3 entries per batch, at most 2 attempts per mint with a 30-slot gap, order/position/cash caps respected, and the main ticket halves below 8.5 SOL equity and stops below 7.0 SOL. The bot reads no clock, environment or randomness, so two executions agree exactly.

## Run

Requires Node 22.18 or later (TypeScript runs as-is; no build, no install):

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored kit shim in `vendor/makefun-bot.ts`.
