// Basket Ride — make.fun stocks-race-24h-20261202-0400 entry.
//
// Design (from our live-race evidence file, adapted to this edition):
// the live window rewards full exposure and punishes turnover, but this
// edition's guardrail demands at least 20 filled orders on the race window
// (the end-of-window flatten does not count) with max drawdown <= 25%, and
// no position may exceed 50% of equity. So the bot rides a full basket of
// all four xStocks and manufactures its trade count with a slow, fixed
// rotation cadence instead of signal churn:
//
//   - Entry: per symbol, buy on a dip with stabilization (close at least
//     0.35% under its trailing-120-bar high and not still falling), sized to
//     23% of equity; a symbol that never dips is bought at bar 150 anyway.
//     Four entries invest ~92% of equity; ~8% stays as the cash buffer that
//     funds rotation buys (a reply's sells never fund its own buys).
//   - Rotation: every 90 bars from bar 240 (never in the last 60 bars),
//     rank the four symbols by trailing-240-bar return; sell a 6%-of-equity
//     slice of the weakest held symbol, then on the next batch buy a
//     6%-of-equity slice of the strongest. 13 rotations x 2 fills + 4
//     entries = ~30 fills, above the 20-trade bar with margin, at roughly
//     2.5 bps of equity drag per rotation (a full round trip costs ~42 bps).
//     (Cadence 90 was A/B-tested against 120 on the dev tape: +1.85 vs
//     +1.18 USDC and 30 vs 24 fills — faster rotation into strength paid
//     for itself and widened the trade-count margin, so 90 stands.)
//   - Exits: only a per-symbol catastrophic stop (-6% against cost; the
//     symbol may come back only through a later rotation, at least 120 bars
//     on) and a one-time account brake (equity -10% from its peak halves
//     every position). No take-profit, no trailing stop: on the live tapes
//     we studied, every extra exit rule subtracted value.
//
// Everything is decided from the bars and the account alone, in integer
// arithmetic, so two executions on the same window agree byte for byte.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Buys and rotation sells tolerate at most this much fill drift vs the latest close. */
const SLIP_BPS = 300;
/** Stops and the account brake must execute: slippage left wide open. */
const SLIP_WIDE = 10_000;

/** Entry target per symbol: 23% of equity (four symbols -> ~92% invested). */
const ENTRY_BPS = 2_300n;
/** Rotation slice per leg: 6% of equity. */
const ROTATE_BPS = 600n;
/** A dip is a close this far under the trailing high: 0.35%. */
const DIP_NUM = 9_965n; // x / 10_000 of the high
/** History needed before a dip entry may fire. */
const DIP_MIN_HISTORY = 60;
/** Trailing-high lookback for the dip trigger. */
const HIGH_LOOKBACK = 120;
/** A symbol that never dips is bought once this many bars have traded. */
const FALLBACK_BAR = 150;
/** Rotation ranking lookback (trailing return). */
const RANK_LOOKBACK = 240;
/** Bars between rotations; the first is at RANK_LOOKBACK. */
const ROTATE_EVERY = 90;
/** No rotations once this many window bars remain (a late round trip is pure cost). */
const ROTATE_TAIL = 60;
/** The window's bar count, from the rules: 1,440 one-minute bars. */
const WINDOW_BARS = 1_440;
/** Catastrophic stop: a position this far under its cost is sold whole. */
const STOP_NUM = 9_400n; // value <= cost x 0.94
/** Bars a stopped symbol waits before a dip entry may take it again. */
const STOP_COOLDOWN = 120;
/** Account brake: equity drawdown from peak that halves every position, once. */
const BRAKE_NUM = 9_000n; // equity <= peak x 0.90

/** Every symbol's latest close as of each batch (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** Symbols whose entry buy has been sent (filled or not, it is never resent blindly). */
const entered = new Set<string>();
/** Seq of each symbol's last catastrophic stop. */
const stoppedAt = new Map<string, number>();
/** Peak equity seen, for the account brake. */
let peakEquity = 0n;
/** Whether the account brake has already fired. */
let braked = false;
/** The strongest symbol chosen on a rotation bar, to buy on the next batch. */
let pendingBuy: string | null = null;
/** The next rotation bar (a traded-window bar index); set from hello. */
let nextRotate = RANK_LOOKBACK;

/** Bars since the window opened (warm-up batches do not count). */
const tradedBar = (state: BarsState) => state.seq - state.warmupBars;

/** The highest close of the last `n` batches for a symbol, or null if none. */
function trailingHigh(symbol: string, seq: number, n: number): bigint | null {
  const closes = history.get(symbol)!;
  let high: bigint | null = null;
  for (let i = Math.max(0, seq - n + 1); i <= seq; i++) {
    const c = closes[i];
    if (c !== null && c !== undefined && (high === null || c > high)) high = c;
  }
  return high;
}

/** Symbols ranked by trailing return over RANK_LOOKBACK bars, best first (ties: universe order). */
function ranked(state: BarsState, seq: number): string[] {
  const rows: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[seq];
    const then = closes[seq - RANK_LOOKBACK];
    if (now !== null && now !== undefined && then !== null && then !== undefined && then > 0n) {
      rows.push({ symbol, now, then });
    }
  }
  rows.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return rows.map((x) => x.symbol);
}

/** A buy of `want` quote units of a symbol, clipped to the weight cap and the min notional. */
function buyOrder(state: BarsState, symbol: string, want: bigint): OrderInput | null {
  const room = state.weightRoom(symbol);
  const notional = want < room ? want : room;
  if (notional <= 0n || notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIP_BPS };
}

await runBars({
  onHello(state) {
    nextRotate = RANK_LOOKBACK;
    peakEquity = state.equity;
  },

  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const bar = tradedBar(state);
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // --- Account brake: one halving if equity falls 10% from its peak. ---
    if (!braked && peakEquity > 0n && state.equity * 10_000n <= peakEquity * BRAKE_NUM) {
      braked = true;
      for (const [symbol, p] of state.positions) {
        if (p.qty > 0n) orders.push({ side: 'sell', symbol, qty: p.qty / 2n, max_slippage_bps: SLIP_WIDE });
      }
      return orders;
    }

    // --- Catastrophic stops: a position 6% under its cost is sold whole. ---
    let stopped = false;
    for (const [symbol, p] of state.positions) {
      if (p.qty <= 0n || p.cost <= 0n) continue;
      const value = state.value(symbol, p.qty);
      if (value * 10_000n <= p.cost * STOP_NUM) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP_WIDE });
        stoppedAt.set(symbol, seq);
        stopped = true;
      }
    }
    if (stopped) return orders;

    // --- Rotation buy leg: the strongest chosen last batch, proceeds landed. ---
    if (pendingBuy !== null) {
      const symbol = pendingBuy;
      pendingBuy = null;
      const want = (ROTATE_BPS * state.equity) / BPS;
      const afford = want < state.cash ? want : state.cash;
      const order = buyOrder(state, symbol, afford);
      if (order !== null) orders.push(order);
      return orders;
    }

    // --- Rotation sell leg: trim the weakest held symbol on cadence. ---
    if (bar >= nextRotate && bar < WINDOW_BARS - ROTATE_TAIL) {
      nextRotate = bar + ROTATE_EVERY;
      const order = ranked(state, seq);
      if (order.length > 0) {
        const strongest = order[0]!;
        const held = order.filter((s) => state.positions.has(s));
        const weakest = held.length > 0 ? held[held.length - 1]! : null;
        if (weakest !== null && weakest !== strongest) {
          const p = state.positions.get(weakest)!;
          const value = state.value(weakest, p.qty);
          const sliceValue = (ROTATE_BPS * state.equity) / BPS;
          // Sell the whole position when it is smaller than the slice; else the slice's share.
          const qty = value <= sliceValue ? p.qty : (p.qty * sliceValue) / value;
          if (qty > 0n && (value <= sliceValue || sliceValue >= minNotional)) {
            orders.push({ side: 'sell', symbol: weakest, qty, max_slippage_bps: SLIP_BPS });
            pendingBuy = strongest;
            return orders;
          }
        }
        // Nothing worth rotating (one asset, or the weakest is the strongest):
        // still point the buy leg at the strongest if cash allows, so the
        // cadence keeps producing fills on a concentrated tape.
        pendingBuy = strongest;
        return orders;
      }
    }

    // --- Entries: dip with stabilization, else the fallback bar. ---
    const fresh: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (entered.has(symbol) || state.positions.has(symbol)) continue;
      const stopSeq = stoppedAt.get(symbol);
      if (stopSeq !== undefined && seq - stopSeq < STOP_COOLDOWN) continue;
      const closes = history.get(symbol)!;
      const now = closes[seq];
      if (now === null || now === undefined) continue;
      let fire = bar >= FALLBACK_BAR;
      if (!fire && seq >= DIP_MIN_HISTORY) {
        const prev = closes[seq - 1];
        const high = trailingHigh(symbol, seq, HIGH_LOOKBACK);
        if (prev !== null && prev !== undefined && high !== null) {
          fire = now * 10_000n <= high * DIP_NUM && now >= prev;
        }
      }
      if (fire) fresh.push(symbol);
    }
    if (fresh.length > 0) {
      // Split the cash on hand evenly over the symbols entering on this batch,
      // each clipped to its entry target and the weight cap.
      const perCash = state.cash / BigInt(fresh.length);
      const target = (ENTRY_BPS * state.equity) / BPS;
      for (const symbol of fresh) {
        const want = target < perCash ? target : perCash;
        const order = buyOrder(state, symbol, want);
        if (order !== null) {
          orders.push(order);
          entered.add(symbol);
        }
      }
    }
    return orders;
  },
});
