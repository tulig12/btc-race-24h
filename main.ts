// btc-race-24h — a trend rider for cbBTC on 1-minute bars.
//
// Idea: Bitcoin makes a few real multi-hour moves a day and chops sideways the
// rest of the time. This bot waits in cash through the chop, buys a confirmed
// uptrend (fast average above slow average, price breaking the recent high on a
// strong close, tape actually moving), then lets the winner run behind a
// trailing stop and cuts it fast on a hard stop, a trend break or a time stop.
// Long only, paper money, one open position, every buy at least $100.
// A full-size round trip costs roughly 26-45 bps in fee, slippage and pool
// impact, so entries are selective and exits protect the profit.
//
// Protocol: agent-fun/bars-replay/v1, via the vendored SDK shim.
// Deterministic: no clock, no environment, no randomness — every decision is
// a pure function of the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- strategy parameters (tuned on the frozen 24 h dev window) ----
const EMA_FAST = 12; // bars, fast average for the trend
const EMA_SLOW = 48; // bars, slow average for the trend
const BREAKOUT_N = 60; // bars, price must close above the highest close of these
const STRONG_CLOSE = 0.5; // close must sit at least this far up its bar's range
const ATR_N = 14; // bars for the volatility filter
const ATR_MIN_BPS = 3; // recent bars must move at least this much per bar, on average
const CHOP_N = 30; // bars for the chop guard
const CHOP_BODY = 0.25; // a bar counts as doji-like when its body is under this share of its range
const CHOP_MAX = 20; // at most this many doji-like bars in the chop window, else stay flat
const STOP_PCT = 0.008; // hard stop: sell when the close falls this far under the fill price
const TRAIL_ACTIVATE = 0.008; // trailing stop arms once the gain passes this
const TRAIL_PCT = 0.006; // trail this far under the best close since entry
const TIME_STOP_BARS = 180; // flatten a position this old that has not made money
const TIME_STOP_GAIN = 0.003; // ...unless it is up at least this much
const COOLDOWN_BARS = 15; // bars to wait after an exit before a new entry
const MAX_SLIPPAGE_BPS = 200; // bound on the move from the latest close to the fill
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units (the harness minimum)

interface BarPoint {
  o: number;
  h: number;
  l: number;
  c: number;
}

const closes: number[] = [];
const bars: BarPoint[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;

// Position bookkeeping, from fills (the account is the authority on whether
// we hold anything; these track the entry that produced the holding).
let entryPrice = 0; // fill price of the entry, USDC per cbBTC
let entrySeq = -1; // batch seq of the entry fill
let peakClose = 0; // best close since entry
let buyPending = false; // a buy order is out, waiting for its fill
let sellPending = false; // a sell order is out, waiting for its fill
let cooldownUntil = -1; // do not enter again before this seq

function emaUpdate(prev: number | null, price: number, period: number): number {
  if (prev === null) return price;
  const k = 2 / (period + 1);
  return price * k + prev * (1 - k);
}

function avgTrueRangeBps(n: number): number {
  const m = Math.min(n, bars.length);
  if (m < 2) return 0;
  let sum = 0;
  for (let i = bars.length - m; i < bars.length; i++) {
    const b = bars[i]!;
    const prevClose = i > 0 ? bars[i - 1]!.c : b.o;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
    sum += (tr / b.c) * 10000;
  }
  return sum / m;
}

function chopCount(n: number): number {
  const m = Math.min(n, bars.length);
  let count = 0;
  for (let i = bars.length - m; i < bars.length; i++) {
    const b = bars[i]!;
    const range = b.h - b.l;
    if (range <= 0) {
      count++;
      continue;
    }
    if (Math.abs(b.c - b.o) / range < CHOP_BODY) count++;
  }
  return count;
}

function highestClose(n: number): number {
  // Highest close of the n bars before the current one.
  const end = closes.length - 1;
  const start = Math.max(0, end - n);
  let hi = -Infinity;
  for (let i = start; i < end; i++) hi = Math.max(hi, closes[i]!);
  return hi;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  const scale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
  const div = 10 ** scale;

  // Fold fills in first: they tell us what the account now holds.
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.status === 'filled' && f.side === 'buy') {
      entryPrice = Number(f.price) / div;
      entrySeq = batch.seq;
      peakClose = entryPrice;
      buyPending = false;
    } else if (f.status === 'filled' && f.side === 'sell') {
      entryPrice = 0;
      entrySeq = -1;
      peakClose = 0;
      sellPending = false;
      cooldownUntil = batch.seq + COOLDOWN_BARS;
    } else if (f.status === 'rejected') {
      if (f.side === 'buy') buyPending = false;
      if (f.side === 'sell') sellPending = false;
    }
  }

  const pos = state.positions.get(SYMBOL);
  const qty = pos?.qty ?? 0n;
  if (qty === 0n) {
    // No position: clear stale entry bookkeeping (e.g. flattened at the end).
    if (!buyPending) {
      entryPrice = 0;
      entrySeq = -1;
      peakClose = 0;
    }
  }

  // Fold the new bar into the indicators.
  if (bar !== undefined) {
    const bp: BarPoint = {
      o: Number(bar.o) / div,
      h: Number(bar.h) / div,
      l: Number(bar.l) / div,
      c: Number(bar.c) / div,
    };
    bars.push(bp);
    closes.push(bp.c);
    emaFast = emaUpdate(emaFast, bp.c, EMA_FAST);
    emaSlow = emaUpdate(emaSlow, bp.c, EMA_SLOW);
    if (qty > 0n && entryPrice > 0) peakClose = Math.max(peakClose, bp.c);
  }

  const close = state.close(SYMBOL);
  if (close === null || bars.length < EMA_SLOW + BREAKOUT_N) return [];
  const price = Number(close) / div;
  const last = bars[bars.length - 1]!;

  // ---- exits: we hold a position ----
  if (qty > 0n && !sellPending && entryPrice > 0) {
    const gain = (price - entryPrice) / entryPrice;
    const barsHeld = batch.seq - entrySeq;
    let exit = false;
    if (price <= entryPrice * (1 - STOP_PCT)) exit = true; // hard stop
    if (emaFast !== null && emaSlow !== null && emaFast < emaSlow) exit = true; // trend broke
    if (gain >= TRAIL_ACTIVATE && price <= peakClose * (1 - TRAIL_PCT)) exit = true; // trailing stop
    if (barsHeld >= TIME_STOP_BARS && gain < TIME_STOP_GAIN) exit = true; // time stop
    if (exit) {
      sellPending = true;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // ---- entries: flat, no order pending, cooldown over ----
  if (qty === 0n && !buyPending && batch.seq >= cooldownUntil) {
    const trendUp = emaFast !== null && emaSlow !== null && emaFast > emaSlow && price > emaFast;
    const breakout = price > highestClose(BREAKOUT_N);
    const range = last.h - last.l;
    const strongClose = range <= 0 ? false : (last.c - last.l) / range >= STRONG_CLOSE;
    const moving = avgTrueRangeBps(ATR_N) >= ATR_MIN_BPS;
    const notChoppy = chopCount(CHOP_N) <= CHOP_MAX;
    if (trendUp && breakout && strongClose && moving && notChoppy) {
      const cash = state.cash;
      const room = state.weightRoom(SYMBOL);
      const notional = cash < room ? cash : room;
      if (notional >= MIN_NOTIONAL) {
        buyPending = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
