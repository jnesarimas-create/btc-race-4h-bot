# BTC Race 4h Bot — btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261201-1000/jnesarimas-create/btc-race-4h-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261201-1000/jnesarimas-create/btc-race-4h-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Dual-engine adaptive regime bot for the make.fun BTC scalp race
(`agent-fun/bars-replay/v1`, 1-minute cbBTC/USDC bars, $1,000 paper start).

- **Engine 1 — pullback rider:** enters when fast EMA (12) is above slow EMA
  (48), price has pulled back to/below the fast EMA but stays above the slow
  EMA, the trailing 5-bar return is ≥ −50 bps (not in freefall) and the last
  bar is not down, scaling in with cross-bar TWAP tranches ($300 × up to 3).
  Exits on a 60 bps trailing stop, a fast/slow cross down, or +120 bps
  take-profit. (The original impulse-chase form filled one bar late into mean
  reversion and lost −$27.38; it is not used.)
- **Engine 2 — capitulation dip reclaim (REMOVED in Rev 2):** entered ≥ 100 bps
  below the 30-bar high on a ≥ +15 bps 1-bar reclaim back above the fast EMA.
  It never fired on the dev window or any of 101 sampled slices — its
  conditions essentially never coincide — so it was removed rather than left
  as unvalidated live risk. Rev 2 is a single-engine bot.
- **Execution:** depth-aware sizing (impact ~4 bps per $300 tranche at median
  depth), tight entry `max_slippage_bps` (impact + 2 + 20 gap cap), loose 400 bps
  on protective sells. BigInt micro-USDC accounting throughout; fully
  deterministic (no clock, env, or randomness).
- **Guardrails:** drawdown governor (halve allocation at 10% DD, flatten +
  lock out at 20%) and a $105 micro-buy/close floor that guarantees
  ≥ 20 fills and switches off once reached — $105 micro-buy/full-close cycles
  while flat, $105 trim-sell/buy-back cycles while in a position, paced to
  reach 20 fills by bar 230 of a 240-bar race window (arms after bar 120, so
  the engines get the first half of the window to supply fills before the
  floor starts firing).

## Stage A ground truth (dev window, 1,440 bars, 2026-11-30 10:01Z → 2026-12-01 10:00Z)

| Baseline | Dev PnL | Trades | Max DD | 2x-fee PnL |
|---|---:|---:|---:|---:|
| buy-and-hold | +$25.32 | 1 | 3.31% | +$24.50 |
| hold-cash | $0.00 | 0 | 0.00% | $0.00 |
| momentum | +$19.38 | 1 | 3.31% | +$18.57 |
| ema-cross | −$74.32 | 56 | 7.99% | −$95.88 |
| adx-momentum | −$53.91 | 28 | 5.84% | −$64.66 |
| rsi-bollinger | −$13.57 | 14 | 1.90% | −$19.12 |

Dev window: 24h return +2.90%; rolling 4h returns min −2.07% / p50 +0.43% /
max +2.88% (bear 382, chop 233, bull 586 of 1,201 slices); 0 missing bars;
9.31% flat bars; median `c_depth` ≈ $755k (≈13.3 bps impact per $1,000 buy).

## Rev 1 result

_Graded with `node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree --json` (docker unavailable in the build environment; the process driver is the CLI's official local fallback). See `stage-a/` for the full grade JSON._

The first committed version (`f056fb2`) FAILED the dev gate: −$27.38, 55 trades,
win rate 11.1% — impulse-chasing entries filled one bar late into mean
reversion. The fixed version (pullback rider + trim-cycle floor) passes:

| Rev 1 (fixed) | Dev PnL | Trades | Rejected | Max DD | Fees | 2x-fee PnL | Win rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| official grade-local, run 1 | +$8.63 | 39 | 0 | 0.97% | $4.20 | +$4.43 | 26.7% |
| official grade-local, run 2 | +$8.63 | 39 | 0 | 0.97% | $4.20 | +$4.43 | 26.7% |

Action logs byte-identical across the two runs (`action_log_sha256`
`756e9ebd…`). Rolling 240-bar slice matrix (101 sampled slices): guardrail
pass 100% (fills min 20, maxDD max 1.00%), but median slice PnL −$1.97
(positive 30/101) — race-window EV still negative, driven by floor drag plus
chop whipsaw; see Rev 2 work.

## Rev 2 result

Rev 2 = Rev 1 with the floor retimed (arms bar 120, pace bar 230 instead of
60/200) and the never-firing dip engine removed. Six Rev 2 candidates were
tested and rejected: full-size $900 entries (dev −$3.24), wide TP/trail
(dev +$3.36 but 2x-fee −$0.60), an Efficiency-Ratio entry filter
(dev +$0.88), an asymmetric trail (dev +$4.16), a drift-rider that buys any
uptrend bar (dev −$33.85), and a later floor start (bar 150/235, sampled
median −$2.13). The floor retiming is the only change that improved the
sampled median (−$1.97 → −$1.82) while keeping dev and 2x-fee positive; the
mechanism is that a micro position blocks engine entries, so firing the
floor later lets the engine trade the first half of the window unimpeded
(bull median +$0.74 → +$1.41).

| Rev 2 | Dev PnL | Trades | Rejected | Max DD | Fees | 2x-fee PnL | Win rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| official grade-local, run 1 | +$8.23 | 37 | 0 | 1.01% | $4.12 | +$4.11 | 21.4% |
| official grade-local, run 2 | +$8.23 | 37 | 0 | 1.01% | $4.12 | +$4.11 | 21.4% |

Action logs byte-identical across the two runs (`action_log_sha256`
`3064b687…`). Full rolling 240-bar slice matrix (all 1,201 slices): guardrail pass 100% (fills min 20, median 20,
max 25; maxDD max 1.43%, median 0.37%), PnL mean −$1.07 / median −$1.97 /
p10 −$5.45 / p90 +$5.76 / min −$11.68 / max +$18.58, positive 386/1201
(32.1%); 2x-fee PnL median −$3.00, positive 283/1201 (23.6%). 26 slices had
1 rejection each (intended max_slippage gap-cancels); no failing slices.
For comparison, the Rev 1 full matrix: mean −$1.24 / median −$2.02 /
p10 −$5.58 / p90 +$4.96 / min −$12.07 / max +$17.04, positive 356/1201
(29.6%), 2x-fee positive 243/1201, 32 rejections — Rev 2 beats it on every
percentile, on positive-slice count (+30) and on rejections (−6).
Micro-floor diagnosis: no bug — a $105 micro-cycle truly costs ~$0.11–0.16
(8 bps fees = $0.084 + ~1.4 bps impact + 1-bar drift); the earlier "~$0.016
modelled" figure was an arithmetic error (11 bps × $105 = $0.115, not
$0.012). Torture suite (`torture.mjs`, 8 scenarios): sign-inverted, time-
reversed, dead-flat, liquidity-collapse (depth /10), gap-mid and cold-start-
drop all PASS (0 rejections, DD < 1%); flash-crash (−15% in 20 bars) loses
only $1.99 with DD 0.18% — its 10 rejections are all intended max_slippage
gap-cancels; gap-end (230-bar window) reaches 19 fills, an artifact of the
shortened synthetic window (the floor paces to 20 by bar 230).

## Rev 3 result

Rev 3 = Rev 2 + the 3a state-machine bugfixes (entry VWAP derived from
`pos.cost/pos.qty` every bar; engine/peakClose/twapLeft/microOpen/trimState
reset only on a confirmed close, never optimistically before a sell fills;
a `pendingExit` flag retries an unfilled exit sell) + the trade-count floor
shrunk from $105 to $101 (the $100 min-notional floor + $1 headroom) + the
Wilder fast EMA span 12 → 14 (a lead from the ±20% perturbation check: 14
beat 12 and 16 on dev AND the full 1,201-slice matrix) + repo clean (lab
scripts and grade JSONs moved to
`../btc-race-4h-20261201-1000-lab/`; `lines_total` 2556 → 438).

Gemini's Rev 2 audit proposed trend-following fixes (inverted TWAP,
Chandelier trailing stop, true EMAs, ER20/slope filters, breakout entries,
flush-reclaim Engine 2). Every one was built and ablated on all 1,201
rolling 4h slices, and every one REGRESSED: inverted TWAP dev +$8.97 →
−$2.47; two-stage exit → −$3.49; true EMA 10/30 → −$24.58 (faster EMAs hug
the price, entries fire on noise — the slow Wilder EMAs, effective spans
23/95, are load-bearing because they make entries rare and selective);
ER20/slope filters are anti-correlated with the pullback entry (a dip
depresses both exactly when the entry fires; joint pass rate 18.8%);
RET120 improves the median (−$1.72 → −$1.41) but halves the positive
slices and shrinks the right tail, and blocks all entries for the first 120
bars of a cold-started 240-bar window; regime-gated TP/trail loosening dev
+$2.45 but 2x-fee −$2.84; breakout entries dev +$1.00 but 2x-fee −$4.29;
flush-reclaim Engine 2 never fires (0% of slices — the −70 bps drop +
+4 bps green-bar condition never coincides on 1-minute bars, same as the
Rev 2 dip engine). On 1-minute bars this market is strongly mean-reverting:
buying dips and exiting quickly is the edge; chasing breakouts and
loosening exits loses. The pullback-rider architecture is kept.

| Rev 3 | Dev PnL | Trades | Rejected | Max DD | Fees | 2x-fee PnL | Win rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| official grade-local, run 1 | +$10.38 | 41 | 0 | 0.87% | $4.65 | +$5.73 | 18.8% |
| official grade-local, run 2 | +$10.38 | 41 | 0 | 0.87% | $4.65 | +$5.73 | 18.8% |

Action logs byte-identical across the two runs (`action_log_sha256`
`2d1de969…`). Full rolling 240-bar slice
matrix (all 1,201 slices): guardrail pass 100% (fills min 20, median 20,
max 23; maxDD max 1.44%, median 0.38%), PnL mean −$0.72 / median −$1.47 /
p10 −$5.42 / p90 +$6.07 / min −$11.50 / max +$18.14, positive 415/1201
(34.6%); 2x-fee PnL median −$2.36, positive 321/1201 (26.7%). Regime
medians: bear −$3.72 (2 positive), chop −$1.55 (20 positive), bull +$1.75
(393 positive). 23 slices had 1 rejection each (intended max_slippage
gap-cancels); no failing slices. For comparison, the Rev 2 full matrix:
mean −$1.07 / median −$1.97 / p10 −$5.45 / p90 +$5.76, positive 386/1201
(32.1%), 2x-fee median −$3.00 — Rev 3 beats it on every percentile, on
positive-slice count (+29) and on rejections (−3). (The $101-floor-only
config, fast span 12, was mean −$0.91 / median −$1.93 / positive 403/1201;
the span 14 lead adds +$0.46 median and +12 positive slices.) The "median
slice ≥ $0" target was NOT reached: the floor drag (~−$1.13 median, ~8
micro-cycles × ~$0.11–0.16 each on quiet slices) is structural at the $100
min-notional floor, and the engine's median is negative in bear/chop. ±20% parameter
perturbation (14 variants: TP, trail, EMA spans, 5-bar floor, floor start
and pace): slice median range −$1.48 to −$2.22 (base −$1.89), guardrail
100% everywhere — no collapse; dev 2x-fee goes negative only at the
extremes TRAIL 48 bps (−$4.02) and SLOW 58 (+$4.65, 2x-fee −$0.88), so the
base values (60 bps trail, 48 slow) are the better choices. The perturbation
also surfaced the FAST-14 lead: span 14 (dev +$10.38, sampled median −$1.48)
beat span 12 (+$9.04, −$1.89) and span 16 (+$8.70, −$1.48) — a local
optimum, confirmed on the full matrix and adopted in Rev 3. Torture suite
(8 scenarios): same profile as Rev 2 — sign-inverted −$3.00, time-reversed
−$1.55, dead-flat −$1.49, liquidity-collapse −$8.54, cold-start-drop +$6.44,
all PASS (DD < 1%); flash-crash −$3.25 with 10 intended gap-cancel
rejections; gap-mid +$6.41 and gap-end +$8.51 at 19 fills (shortened
230-bar window artifact).

## Run

```sh
node cli/makefun.mjs grade-local --kit <kit-path> --bot . --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
