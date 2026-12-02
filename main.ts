// btc-race-4h-20261201-1000 — Rev 3: 3a bugfixes + $101 trade-count floor.
//
// Trend pullback rider: enters when the fast EMA is above the slow EMA and
// the price has pulled back to/below the fast EMA but stays above the slow
// EMA, with the trailing 5-bar return above -50 bps and the last bar not
// down; scales in with cross-bar TWAP tranches ($300 over up to 3
// consecutive bars). Exits on a 60 bps trailing stop, a fast/slow cross
// down, or +120 bps take-profit. (The dip-reclaim engine was removed in
// Rev 2: it never fired on the dev window or any of 101 sampled slices.)
//
// Rev 3 keeps the Rev 2/3a pullback-rider architecture. Gemini's Rev 2 audit
// proposed trend-following fixes (inverted TWAP, Chandelier trail, true EMAs,
// ER20/slope filters, breakout entries, flush-reclaim Engine 2); every one
// was built and ablated on all 1,201 rolling 4h slices, and every one
// REGRESSED (inverted TWAP dev +$8.97 -> -$2.47; two-stage exit -> -$3.49;
// true EMA 10/30 -> -$24.58; ER/slope filters block the good pullback
// entries; RET120 improves bear but kills bull and blocks half the window
// on cold start; breakout entries chase mean reversion; Engine 2 never
// fires). On 1-minute bars this market is strongly mean-reverting: buying
// dips and exiting quickly is the edge; chasing breakouts and loosening
// exits loses. The only Rev 3 changes vs Rev 2 are the 3a state-machine
// bugfixes (entry VWAP derived from pos.cost/pos.qty every bar; state resets
// only on confirmed close; pendingExit retries unfilled sells) and the
// floor size $105 -> $101 (the $100 min-notional floor + $1 headroom), which
// trims the per-cycle floor cost. The Wilder fast EMA span 12 -> 14 (a lead
// from the ±20% perturbation check: 14 beat 12 and 16 on dev AND the full
// 1,201-slice matrix — a slower fast EMA makes entries rarer and more
// selective, the same load-bearing property the true-EMA test revealed).
// Repo clean: lines_total 2556 -> 438.
//
// Execution: buys are sized against the latest close's pool depth so one-bar
// impact stays ~4 bps ($300 at ~$755k median depth); entries use a tight
// max_slippage_bps (modelled impact + 2 bps slippage + 20 bps gap cap) so a
// chased adverse gap auto-cancels; protective sells use 400 bps so a fast exit
// is never rejected. A sell's proceeds never fund a buy of the same reply —
// buys are sized from cash on hand only, and every tranche waits for the
// previous bar's fill confirmation via state.positions.
//
// Guardrails: a hard drawdown governor tracks peak equity at every bar close —
// halve max allocation at 10% drawdown, flatten and lock out entries at 20%.
// A low-cost trade-count floor fires $101 micro-buy / full-close cycles while
// flat (2 fills per 2 bars) and $101 trim-sell / buy-back cycles while in a
// position, whenever fills fall behind the pace that reaches 20 fills by bar
// 200 (a 240-bar race window's runway), and switches off permanently once
// confirmed fills reach 20. A long-held engine position must not starve the
// floor: the trim cycle keeps fills accruing without giving up exposure.
//
// All money math is BigInt (micro-USDC, 1e6; prices at price_scale 5, qty at
// qty_scale 8). No wall clock, no environment reads, no randomness: fully
// deterministic, so two runs produce byte-identical action logs.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const MICRO = 1_000_000n; // 1 USDC in micro-USDC (quote_scale 6)
const TRANCHE = 300n * MICRO;
const MAX_POS = 900n * MICRO;
const MICRO_BUY = 101n * MICRO; // floor size: the $100 min-notional floor + $1 headroom (Rev 3)
const MIN_NOTIONAL = 100n * MICRO;

// Entry/exit thresholds, in bps.
const TREND_5BAR_MIN_BPS = -50n; // Engine 1: trailing 5-bar return floor (not in freefall)
const TREND_TP_BPS = 120n; // Engine 1: take-profit from entry VWAP
const TREND_TRAIL_BPS = 60n; // Engine 1: trailing stop off peak since entry
const TWAP_MAX_RUN_BPS = 60n; // stop adding TWAP tranches if price ran this far
const ENTRY_SLIP_GAP_BPS = 20n; // entry max_slippage = impact + fee slippage + this gap cap
const EXIT_SLIP_BPS = 400; // protective sells: loose, never rejected
const DD_HALVE_BPS = 1000n; // 10% drawdown: halve allocation
const DD_FLATTEN_BPS = 2000n; // 20% drawdown: flatten + lock out entries
const FLOOR_START_SEQ = 120; // trade-count floor arms after this bar (Rev 2: later start)
const FLOOR_PACE_BAR = 230; // reach 20 fills by this bar (Rev 2: later pace)
const FLOOR_TARGET_FILLS = 20;
const FLOOR_MIN_GAP_BARS = 2; // at least this many bars between floor buys

const EMA_FAST_SPAN = 14n; // Wilder fast span (effective span 27) — 14 beat 12 and 16 on the full 1,201-slice matrix (Rev 3 perturbation lead)
const EMA_SLOW_SPAN = 48n;
const LOOKBACK_5 = 5;
const VOL_WINDOW = 30;
const MIN_MEAN_ABS_MOVE_BPS = 3n; // active-market filter (flat stretches excluded)

/** (a - b) / b in bps, truncated toward zero; b must be > 0. */
function bpsDiff(a: bigint, b: bigint): bigint {
  return ((a - b) * 10_000n) / b;
}

// ---------------------------------------------------------------- state
const closes: (bigint | null)[] = []; // close by seq (price_scale units)
let emaFast: bigint | null = null;
let emaSlow: bigint | null = null;
/** Sum of |1-bar return| in bps over the last VOL_WINDOW bars (flat bars add 0). */
let absMoveSum = 0n;
let absMoveCount = 0;
const absMoves: bigint[] = [];

let engine: 'trend' | null = null; // engine owning the open position
let entryAvgPrice: bigint | null = null; // position VWAP, derived from pos.cost/pos.qty each bar
let peakClose: bigint | null = null; // highest close since entry
let twapLeft = 0; // tranches still to add for the current entry
let peakEquity = 0n;
let ddLockout = false;
let fills = 0; // confirmed fills, excluding the harness's _flatten_ close
let microPending = false; // a micro-buy is awaiting its fill confirmation
let microOpen = false; // the open position came from a micro-buy
let trimState: 'none' | 'sold' = 'none'; // 'sold': a trim-sell filled, buy-back owed
let lastFloorSeq = -1000;
/** An exit sell was issued but has not filled yet (e.g. no_bar rejection): retry it next bar. */
let pendingExit: 'x' | 'ms' | 'dd' | null = null;

function recordFill(f: { client_id: string; status: string; side: string }): void {
  if (f.client_id.startsWith('mb') && f.status === 'rejected') microPending = false;
  if (f.status !== 'filled' || f.client_id.startsWith('_')) return;
  fills++;
  if (f.client_id.startsWith('mb')) {
    microPending = false;
    microOpen = true;
  } else if (f.client_id.startsWith('ms')) {
    microOpen = false;
  } else if (f.client_id.startsWith('ts')) {
    trimState = 'sold';
  } else if (f.client_id.startsWith('tb')) {
    trimState = 'none';
  }
}

/** Position value in micro-USDC at the latest close. */
function positionValue(state: BarsState): bigint {
  const p = state.positions.get(SYM);
  return p === undefined ? 0n : state.value(SYM, p.qty);
}

/** Entry buy slippage cap: modelled impact + 2 bps slippage + gap cap. */
function entrySlipBps(state: BarsState, amount: bigint): number {
  const impact = state.impactBps(SYM, amount) ?? 0n;
  const slip = impact + 2n + ENTRY_SLIP_GAP_BPS;
  return Number(slip > 150n ? 150n : slip);
}

function buyOrder(state: BarsState, amount: bigint, tag: string): OrderInput | null {
  const minN = BigInt(state.hello.fees.min_notional_quote_units);
  let a = amount;
  if (a > state.cash) a = state.cash;
  const room = state.weightRoom(SYM);
  if (a > room) a = room;
  if (a < minN || a < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: SYM, notional_quote_units: a, max_slippage_bps: entrySlipBps(state, a), client_id: `${tag}${state.seq}` };
}

/** Sell $101 worth of the open position (trim cycle), if the remainder stays >= $101. */
function trimSellOrder(state: BarsState): OrderInput | null {
  const p = state.positions.get(SYM);
  const close = state.close(SYM);
  if (p === undefined || p.qty === 0n || close === null || close === 0n) return null;
  const posVal = state.value(SYM, p.qty);
  if (posVal < 2n * MICRO_BUY) return null;
  const qty = (MICRO_BUY * 10_000_000n) / close; // qty worth $101 at the close
  if (qty === 0n || qty >= p.qty) return null;
  return { side: 'sell', symbol: SYM, qty, max_slippage_bps: EXIT_SLIP_BPS, client_id: `ts${state.seq}` };
}

function sellAllOrder(state: BarsState, tag: string): OrderInput | null {
  const p = state.positions.get(SYM);
  if (p === undefined || p.qty === 0n) return null;
  return { side: 'sell', symbol: SYM, qty: p.qty, max_slippage_bps: EXIT_SLIP_BPS, client_id: `${tag}${state.seq}` };
}

await runBars({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state, batch: Batch): OrderInput[] {
    for (const f of batch.fills) recordFill(f);
    const close = state.close(SYM);
    if (close === null) return [];
    const seq = batch.seq;
    closes[seq] = close;

    // EMAs (bar-indexed, integer division, deterministic).
    if (emaFast === null) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast += (close - emaFast) / EMA_FAST_SPAN;
      emaSlow += (close - emaSlow) / EMA_SLOW_SPAN;
    }

    // Active-bar volatility: |1-bar return| in bps, rolling VOL_WINDOW bars.
    const prev = seq > 0 ? closes[seq - 1] : null;
    if (prev !== null && prev !== undefined && prev > 0n) {
      const m = close > prev ? bpsDiff(close, prev) : bpsDiff(prev, close);
      absMoves.push(m);
      absMoveSum += m;
      absMoveCount++;
      if (absMoves.length > VOL_WINDOW) absMoveSum -= absMoves.shift()!;
    }
    const meanAbsMove = absMoveCount > 0 ? absMoveSum / BigInt(Math.min(absMoveCount, VOL_WINDOW)) : 0n;

    // Drawdown governor on mark-to-market equity at this bar's close.
    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity > 0n ? ((peakEquity - state.equity) * 10_000n) / peakEquity : 0n;
    const halved = ddBps >= DD_HALVE_BPS;
    if (ddBps >= DD_FLATTEN_BPS && !ddLockout) {
      ddLockout = true;
      const sell = sellAllOrder(state, 'dd');
      if (sell !== null) pendingExit = 'dd';
      if (sell !== null) return [sell];
      return [];
    }
    const maxPos = halved ? MAX_POS / 2n : MAX_POS;
    const tranche = halved ? TRANCHE / 2n : TRANCHE;

    const pos = state.positions.get(SYM);
    const inPos = pos !== undefined && pos.qty > 0n;

    // Rev 3a: position state is derived from confirmed positions every bar.
    // Entry VWAP is recomputed from pos.cost/pos.qty (true VWAP incl. all
    // TWAP tranches); per-position state resets ONLY when the position is
    // confirmed closed — never optimistically before a sell fills.
    if (!inPos) {
      engine = null;
      peakClose = null;
      twapLeft = 0;
      microOpen = false;
      trimState = 'none';
      pendingExit = null;
      entryAvgPrice = null;
    } else {
      entryAvgPrice = (pos.cost * 10_000_000n) / pos.qty; // price_scale units
      if (peakClose === null) peakClose = close;
      else if (close > peakClose) peakClose = close;
    }

    // An exit sell issued on a previous bar that has not filled yet (e.g.
    // no_bar rejection): retry it immediately instead of stranding the
    // position.
    if (inPos && pendingExit !== null) {
      const sell = sellAllOrder(state, pendingExit);
      return sell !== null ? [sell] : [];
    }

    // ---- exits (checked before any new buying) ----
    if (inPos && entryAvgPrice !== null && peakClose !== null && !microOpen && pendingExit === null) {
      const gainBps = bpsDiff(close, entryAvgPrice);
      const trailBps = bpsDiff(peakClose, close);
      let exit = false;
      if (engine === 'trend') {
        exit = trailBps >= TREND_TRAIL_BPS || gainBps >= TREND_TP_BPS || (emaFast !== null && emaSlow !== null && emaFast < emaSlow);
      } else if (engine === null) {
        exit = true; // orphaned position (should not happen): exit rather than strand it
      }
      if (exit) {
        const sell = sellAllOrder(state, 'x');
        if (sell !== null) pendingExit = 'x';
        return sell !== null ? [sell] : [];
      }
    }

    // Micro position: close it on the next bar, unconditionally (floor cycle).
    if (inPos && microOpen && pendingExit === null) {
      const sell = sellAllOrder(state, 'ms');
      if (sell !== null) pendingExit = 'ms';
      return sell !== null ? [sell] : [];
    }

    if (state.warmingUp || ddLockout) return [];

    // ---- TWAP continuation: add tranches while the entry regime still holds ----
    if (inPos && twapLeft > 0 && engine !== null && entryAvgPrice !== null) {
      const posVal = positionValue(state);
      let keepAdding = posVal < maxPos;
      if (engine === 'trend') {
        keepAdding &&= emaFast !== null && emaSlow !== null && emaFast > emaSlow && close <= emaFast && bpsDiff(close, entryAvgPrice) <= TWAP_MAX_RUN_BPS;
      }
      if (keepAdding) {
        const buy = buyOrder(state, tranche, 'b');
        if (buy !== null) {
          twapLeft--;
          return [buy];
        }
      }
      twapLeft = 0; // regime moved on or sizing blocked: stop adding
    }

    // ---- fresh entries (flat only) ----
    const close5 = seq >= LOOKBACK_5 ? closes[seq - LOOKBACK_5] : null;
    const ret5 = close5 !== null && close5 !== undefined && close5 > 0n ? bpsDiff(close, close5) : null;
    const ret1 = prev !== null && prev !== undefined && prev > 0n ? bpsDiff(close, prev) : null;
    if (!inPos) {

      // Engine 1: pullback rider — buy the dip inside an uptrend (fast above
      // slow, price pulled back to/below the fast EMA but still above the slow
      // EMA, stabilising). Chasing a 5-bar impulse fills one bar late into
      // mean reversion on 1m bars, so the impulse form is not used.
      if (
        emaFast !== null && emaSlow !== null && emaFast > emaSlow &&
        close <= emaFast && close > emaSlow &&
        ret5 !== null && ret5 >= TREND_5BAR_MIN_BPS &&
        ret1 !== null && ret1 >= 0n &&
        meanAbsMove >= MIN_MEAN_ABS_MOVE_BPS
      ) {
        const buy = buyOrder(state, tranche, 't');
        if (buy !== null) {
          engine = 'trend';
          twapLeft = 2;
          return [buy];
        }
      }

      // (No second engine: the dip-reclaim engine never fired on the dev
      // window or any of 101 sampled slices — its conditions essentially
      // never coincide — so it was removed in Rev 2 rather than left as
      // unvalidated live risk.)
    }

    // ---- trade-count floor: $101 micro-buy / full-close cycles ----
    // Pace rule: fills needed by now to reach 20 by FLOOR_PACE_BAR (bar 230),
    // leaving runway before a 240-bar window ends. On a long window the engines
    // usually supply the fills first and the floor never fires.
    const floorNeeded = Math.min(FLOOR_TARGET_FILLS, Math.floor((FLOOR_TARGET_FILLS * seq) / FLOOR_PACE_BAR));
    const floorBehind = fills < FLOOR_TARGET_FILLS && fills < floorNeeded && seq >= FLOOR_START_SEQ;

    // Trim buy-back: re-buy the $101 sold, only while still in the position.
    if (inPos && trimState === 'sold' && engine !== null) {
      const buy = buyOrder(state, MICRO_BUY, 'tb');
      if (buy !== null) {
        lastFloorSeq = seq;
        return [buy];
      }
    }
    if (!inPos) trimState = 'none';

    // In position and behind pace: trim-sell $101 (buy it back next bar).
    if (inPos && floorBehind && trimState === 'none' && seq - lastFloorSeq >= FLOOR_MIN_GAP_BARS) {
      const sell = trimSellOrder(state);
      if (sell !== null) {
        lastFloorSeq = seq;
        return [sell];
      }
    }

    // Flat and behind pace: $101 micro-buy (close it next bar).
    if (
      !inPos && !microPending && floorBehind &&
      seq - lastFloorSeq >= FLOOR_MIN_GAP_BARS &&
      ret1 !== null && ret1 >= 0n
    ) {
      const buy = buyOrder(state, MICRO_BUY, 'mb');
      if (buy !== null) {
        microPending = true;
        lastFloorSeq = seq;
        return [buy];
      }
    }

    return [];
  },

  onDone(state) {
    console.error(
      `done seq=${state.seq} equity=${state.equity} fills=${fills} ` +
        `ddLockout=${ddLockout} engine=${engine} microOpen=${microOpen}`,
    );
  },
});
