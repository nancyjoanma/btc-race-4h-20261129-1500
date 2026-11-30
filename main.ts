// btc-race-4h-20261129-1500 — cbBTC 1-minute scalp bot (DRAFT).
//
// Strategy: fade 15-minute pullbacks inside a slow uptrend, in $100 tranches.
//   BUY  $100 when the 15-minute return is <= -30 bps AND the close is above the
//        mean of the last min(240, seen) closes (uptrend filter).
//   SELL the oldest $100 tranche when the 15-minute return is >= +40 bps, or its
//        gain is >= +100 bps, or it is >= 60 bars old, or its loss is <= -120 bps.
//   At most $1,000 invested (10 tranches). One order per decision at most, plus
//   the matching sell, so at most 2 orders per reply.
// Rationale (dev window, 1,440 bars): the window is dominated by one +222 bps
// 4-hour up-move and one -157 bps down-move; small 1-minute signals lose to the
// ~15 bps round-trip cost, so the bot only trades pullbacks inside a genuine
// uptrend and holds tranches long enough to ride the move. Backtest on the dev
// window: net PnL +$20.55, 38 trades (all in the up-move block), max DD 0.3%.
// Draft grade-local: net PnL +$18.69, 38 trades, max DD 0.54%, deterministic
// (L1 reproduced). Revision (from that grade): tranche age used fill_bar, a
// millisecond timestamp, so the 60-bar hold never fired and one tranche sat
// 895 bars then was re-offered 192 times below the $100 min notional; the age
// now counts batches, sub-$100 tranches are sold bundled to $100, and buys
// skip a bar after a >40 bps move.
// Deterministic: no clock, no environment, no Math.random; only the bars seen.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// price_scale 5, qty_scale 8, quote_scale 6 (USDC raw = USDC * 1e6).
const PRICE_SCALE = 1e5;
const QTY_SCALE = 1e8;
const QUOTE_RAW = 1_000_000;

const TRANCHE_USDC = 100;
const MAX_POS_USDC = 1000;
const FILTER_N = 240; // uptrend mean window (bars)
const MIN_HISTORY = 60; // bars of history before the first trade
const R15_N = 15; // pullback/rip lookback (bars)
const DIP_BPS = 30; // buy when 15-min return <= -30 bps
const RIP_BPS = 40; // sell when 15-min return >= +40 bps
const TARGET_BPS = 100; // sell a tranche at +100 bps gain
const STOP_BPS = 120; // sell a tranche at -120 bps loss
const MAX_HOLD = 60; // sell a tranche after 60 bars
const MAX_SLIPPAGE_BPS = 100;
const WIDE_BAR_BPS = 40; // never buy right after a bar that moved > 40 bps

interface Tranche {
  qty: bigint; // raw qty units (qty_scale 8)
  cost: bigint; // quote raw units, fees included
  entryBar: number; // fill_bar of the buy
}

const closes: number[] = []; // closes in USDC
let tranches: Tranche[] = [];

function trancheValueUsd(t: Tranche, closeUsd: number): number {
  return (Number(t.qty) * closeUsd) / QTY_SCALE;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold this batch's fills into the tranche book (FIFO on sells).
    for (const f of batch.fills ?? []) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        // entryBar is the batch seq the fill is reported on: fill_bar is a
        // millisecond timestamp, not a bar index, so it cannot age a tranche.
        tranches.push({
          qty: BigInt(f.qty),
          cost: BigInt(f.notional_quote_units) + BigInt(f.fee_quote_units),
          entryBar: state.seq,
        });
      } else {
        let q = BigInt(f.qty);
        while (q > 0n && tranches.length > 0) {
          const t = tranches[0];
          if (t.qty <= q) {
            q -= t.qty;
            tranches.shift();
          } else {
            const oldQty = t.qty;
            t.qty -= q;
            t.cost = (t.cost * t.qty) / oldQty;
            q = 0n;
          }
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeUsd = Number(BigInt(bar.c)) / PRICE_SCALE;
    closes.push(closeUsd);
    if (state.warmingUp) return [];
    if (closes.length < MIN_HISTORY) return [];

    // Uptrend filter: close above the mean of the last min(240, seen) closes.
    const n = Math.min(FILTER_N, closes.length);
    let sum = 0;
    for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
    const mean = sum / n;
    const up = closeUsd > mean;

    // 15-minute return in bps.
    let r15 = 0;
    if (closes.length > R15_N) {
      r15 = Math.log(closeUsd / closes[closes.length - 1 - R15_N]) * 1e4;
    }
    // Wide-bar guard: never buy right after a violent bar (the move is
    // already over and the fill would chase it).
    let prevRetBps = 0;
    if (closes.length > 1) {
      prevRetBps = Math.log(closeUsd / closes[closes.length - 2]) * 1e4;
    }

    const orders: OrderInput[] = [];
    let soldValueUsd = 0;

    // Sell the oldest tranche when it is ripe. A sell below $100 notional is
    // rejected unless it empties the position, so a tranche that fell under
    // $100 is sold together with the next oldest tranches until the order
    // reaches $100 (or the whole position, which empties it).
    if (tranches.length > 0) {
      const t = tranches[0];
      const val = trancheValueUsd(t, closeUsd);
      const costUsd = Number(t.cost) / QUOTE_RAW;
      const gainBps = costUsd > 0 ? (val / costUsd - 1) * 1e4 : 0;
      const age = state.seq - t.entryBar;
      if (r15 >= RIP_BPS || gainBps >= TARGET_BPS || age >= MAX_HOLD || gainBps <= -STOP_BPS) {
        let sellQty = 0n;
        let accVal = 0;
        for (const tr of tranches) {
          sellQty += tr.qty;
          accVal += trancheValueUsd(tr, closeUsd);
          if (accVal >= TRANCHE_USDC) break;
        }
        soldValueUsd = accVal;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buy one $100 tranche on a pullback inside the uptrend.
    const posQty = tranches.reduce((a, t) => a + t.qty, 0n);
    const posValueUsd = (Number(posQty) * closeUsd) / QTY_SCALE;
    const cashUsd = Number(state.cash) / QUOTE_RAW;
    if (
      up &&
      r15 <= -DIP_BPS &&
      Math.abs(prevRetBps) <= WIDE_BAR_BPS &&
      cashUsd >= TRANCHE_USDC &&
      posValueUsd - soldValueUsd < MAX_POS_USDC
    ) {
      const roomUsd = Number(state.weightRoom(SYMBOL)) / QUOTE_RAW;
      if (roomUsd >= TRANCHE_USDC) {
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: BigInt(TRANCHE_USDC * QUOTE_RAW),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    return orders;
  },
});
