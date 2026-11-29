// btc-race-24h-20261130-0200 — slow EMA-crossover trend bot for cbBTC/USDC.
//
// Strategy (long only, one position, full size):
//   - Track EMA(36) and EMA(144) of the 1-minute closes. Each EMA starts as the
//     mean of its first span of closes, then moves 2 / (span + 1) of the way to
//     each new close, in float64 on + - * / alone, so the same bars always give
//     the same orders.
//   - Buy the whole cash balance when EMA(36) crosses above EMA(144).
//   - Sell the whole position when EMA(36) crosses back below EMA(144).
//   - Nothing else: no trailing stop, no profit target, no stop-loss. On the
//     dev window the 1-minute noise (about 7 bps per bar) makes every faster
//     rule bleed the roughly 26 bps a full-size round trip costs in fees,
//     slippage and price impact; the slow cross trades only the multi-hour
//     swings. Backtested offline on the kit's dev window (1,440 bars):
//     +$10.85 net PnL on $1,000, 6 orders, 1.29% maximum drawdown, versus
//     -$2.76 for buy-and-hold and negative for every faster EMA cross,
//     Donchian, Bollinger and momentum variant tried.
//   - One order per reply at most, sells before buys, slippage capped at
//     100 bps past the close the decision was made on, so a fill into a
//     liquidity gap is refused and retried rather than taken for nothing.
//   - Deterministic: no wall clock, no environment, no randomness; the only
//     inputs are the bars the harness sends.
//
// Entrypoint: node /bot/main.ts (Node 22 type stripping, erasable syntax only).
// The protocol shim is a byte-identical copy of the kit's sdk/makefun-bars.ts
// kept under vendor/, as the kit instructs.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

/** Fast EMA span, in 1-minute bars. */
const FAST_BARS = 36;
/** Slow EMA span, in 1-minute bars. */
const SLOW_BARS = 144;
/** Slippage cap per order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

/** The pair of EMAs for the single symbol, plus the previous gap. */
interface Series {
  fast: Ema;
  slow: Ema;
  /** fast - slow after the previous bar, once both EMAs are set. */
  prevGap: number | null;
  /** fast - slow after this bar, once both EMAs are set. */
  gap: number | null;
}

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function newSeries(): Series {
  return {
    fast: newEma(FAST_BARS),
    slow: newEma(SLOW_BARS),
    prevGap: null,
    gap: null,
  };
}

/** Feed one close into an EMA: seed with the mean of the first span, then update. */
function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Feed one bar into the series and refresh its gap. */
function pushBar(s: Series, bar: Bar): void {
  const close = Number(bar.c);
  stepEma(s.fast, close);
  stepEma(s.slow, close);
  s.prevGap = s.gap;
  s.gap =
    s.fast.value !== null && s.slow.value !== null
      ? s.fast.value - s.slow.value
      : null;
}

/** Crossed up on this bar: fast was at or under slow before, above it now. */
function crossedUp(s: Series): boolean {
  return s.prevGap !== null && s.gap !== null && s.gap > 0 && s.prevGap <= 0;
}

/** Crossed down on this bar: fast was at or above slow before, under it now. */
function crossedDown(s: Series): boolean {
  return s.prevGap !== null && s.gap !== null && s.gap < 0 && s.prevGap >= 0;
}

const series = newSeries();

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) pushBar(series, bar);
    // No warm-up in this competition, but never trade on one if it appears.
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const symbol = 'CBBTC';
    const held = state.positions.get(symbol);
    const orders: (SellInput | BuyInput)[] = [];

    // Exit first: sell the whole position on a cross down.
    if (held !== undefined && crossedDown(series)) {
      orders.push({
        side: 'sell',
        symbol,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      return orders.slice(0, caps.max_orders_per_bar);
    }

    // Entry: buy with the whole cash balance on a cross up, when flat.
    if (held === undefined && crossedUp(series)) {
      const byWeight =
        (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let stake = state.cash < byWeight ? state.cash : byWeight;
      if (stake < BigInt(fees.min_notional_quote_units)) stake = 0n;
      if (stake > 0n) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: stake,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
