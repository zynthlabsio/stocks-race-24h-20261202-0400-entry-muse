# Basket Ride — an xStocks basket that rides, a rotation that counts

[![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/zynthlabsio/stocks-race-24h-20261202-0400-entry-muse/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/zynthlabsio/stocks-race-24h-20261202-0400-entry-muse/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the make.fun **stocks-race-24h-20261202-0400** race: four
tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars,
$1,000 of paper money, long only, ranked by net PnL on a live 24-hour window
nobody has seen.

## The problem this design solves

Two facts pull in opposite directions:

- Live race windows reward **full exposure and minimal turnover** — a
  full-size round trip here costs ~42 bps in fees, slippage and impact, so
  signal churn donates the edge to friction.
- This edition's guardrail demands **at least 20 filled orders** on the race
  window (the end-of-window flatten does not count) with **max drawdown
  ≤ 25%**, and no position may exceed **50% of equity** — so a one-shot
  single-asset ride is both impossible (weight cap) and disqualified
  (trade count).

## The bot

- **Basket entry.** Each symbol is bought once, at 23% of equity (~92%
  invested across the four, ~8% kept as a cash buffer), on a dip with
  stabilization: the close at least 0.35% under its trailing-120-bar high
  and no longer falling. A symbol that never dips is bought at bar 150
  regardless, so the basket is never left behind.
- **Strength rotation.** Every 90 bars from bar 240 (never in the last
  60), the four symbols are ranked by trailing-240-bar return. The bot
  sells a 6%-of-equity slice of the weakest held symbol and, on the next
  batch — when the proceeds have landed, since a reply's sells never fund
  its own buys — buys a 6% slice of the strongest. Thirteen rotations plus
  four entries make ~30 fills: above the 20-trade bar with margin, at
  roughly 2.5 bps of equity drag per rotation. (A 90-bar cadence beat a
  120-bar one on the dev tape, +1.85 vs +1.18 USDC: rotating into strength
  more often more than paid its own friction.)
- **Exits, almost none.** A per-symbol catastrophic stop at −6% against
  cost (the symbol can return only through a later rotation, after a
  120-bar cooldown) and a one-time account brake that halves every
  position if equity falls 10% from its peak. No take-profit, no trailing
  stop — on the live tapes behind this design, every extra exit rule
  subtracted value.

Everything is decided from the bars and the account alone, in integer
arithmetic with universe-order tie-breaks, so two executions on the same
window produce byte-identical orders.

## Layout

- `main.ts` — the bot (Node 22, TypeScript erasable syntax only).
- `vendor/makefun-bars.ts` — the kit's bars SDK shim, byte-identical to
  `sdk/makefun-bars.ts` in the competition kit.

Built by Zynth Labs for the make.fun stocks-race-24h-20261202-0400 bounty.
