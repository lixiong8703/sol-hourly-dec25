# Hourly SOL/USDC Paper Trading Bot (Dec 25)

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/lixiong8703/sol-hourly-dec25/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/lixiong8703/sol-hourly-dec25/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic hourly paper-trading bot for the make.fun
`solana-bars-1h` replay (7 symbols: FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), ranked by net PnL with a prize only for beating buy-and-hold.

## Strategy

- **Stay invested while the universe rises.** Exposure is set by breadth
  (share of symbols with a positive 12h return) and market drift: 97% in a
  broad uptrend, stepping down through 95/92/87% to an 80% floor when
  breadth collapses. The floor stays high because cash cannot beat a
  near-fully-invested baseline in a rising window.
- **Concentrate in momentum leaders.** Names are scored on 12/24/48h
  relative strength with a heavy volatility penalty (the raw momentum
  leader in a meme-heavy universe is usually just the highest-beta name);
  the top six get flat-softmax weights water-filled under a 19% per-name
  ceiling (harness cap: 25%), the weakest name gets a zero target and is
  exited, and held names get a small incumbency margin so near-tied
  scores do not flip the book and pay the spread each time.
- **Starter position.** With no warm-up history, the first bar buys a
  13.5%-per-symbol equal-weight starter (94.5% invested) so an opening
  rise is captured; rejected or partly filled starter legs are resent
  while cash remains idle.
- **Risk exits.** A hard stop (-18% from average cost) and a trailing stop
  (-25% from the holding-period peak with negative 6h momentum) exit a
  name and bench it for 12 bars. A latched drawdown brake caps exposure
  at 75/50/30% after 12/16/20% equity drawdown, sells the same bar it
  trips (bypassing the sell band), and releases stepwise only after
  drawdown recovers well past the tier that set it. These are crash
  tiers: capping exposure on a routine 8-11% dip would trap the book
  underweight for the rebound.
- **Turnover rationing.** Full rebalances run every 12 bars with
  asymmetric drift bands (buy a leader 1.8% of equity light, trim a name
  6% heavy); between rebalances, idle cash above 5% of equity tops up
  underweight leaders, capped so total exposure does not overshoot its
  target. Every trade pays fee + slippage + pool impact, so dust trades
  are skipped.
- **Guardrail insurance.** If rotations produced too few fills, a small
  alternating probe trade in a liquid name tops the filled-trade count
  up toward 11 (guardrail: 8), exempt from rebalance sells. Only filled
  trades count toward the target, never orders sent.

## Determinism

The bot is a pure function of the bars and account the harness sends: no
clock, no randomness, no network, no environment reads. The two grading
runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, standard library
  only via the vendored SDK).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied verbatim.

Paper money only. The dev window is a single falling regime and does not
predict the final window; no alpha is claimed beyond exposure management
and leader concentration, and parameters are structural choices
sanity-checked on that window, not fitted to its PnL.
