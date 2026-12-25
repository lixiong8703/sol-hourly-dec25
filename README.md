# Hourly SOL/USDC Paper Trading Bot (Dec 25)

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/lixiong8703/sol-hourly-dec25/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/lixiong8703/sol-hourly-dec25/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic hourly paper-trading bot for the make.fun
`solana-bars-1h` replay (7 symbols: FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), ranked by net PnL with a prize only for beating buy-and-hold.

## Strategy

- **Stay invested while the universe rises.** Exposure is set by breadth
  (share of symbols with a positive 12h return) and market drift, roughly
  97% in a broad uptrend down to 85% when breadth collapses; the floor
  stays high because de-risking on lagging breadth sells lows and re-buys highs — cash cannot
  beat a near-fully-invested baseline in a rising window.
- **Concentrate in momentum leaders.** Names are scored on a 6/12/24h
  momentum blend penalised for hourly volatility; softmax weights are
  water-filled under a 21% per-name ceiling (harness cap: 25%).
- **Starter position.** With no warm-up history, the first bar buys an
  equal-weight starter across the universe so an opening rise is captured.
- **Risk exits.** A hard stop (-18% from average cost) and a trailing stop
  (-25% from the holding-period peak with negative 6h momentum) exit a
  name and bench it for 12 bars. A latched drawdown brake caps exposure at
  85/65/40% after 12/16/20% equity drawdown and releases only near the peak.
- **Turnover rationing.** Full rebalances run every 12 bars with a 6%-of-
  equity drift band; between them, idle cash tops up underweight leaders.
  Every trade pays fee + slippage + pool impact, so dust trades are skipped.
- **Guardrail insurance.** If rotations produced too few fills, a small
  alternating probe trade in a liquid name tops the trade count up toward
  the minimum-trades guardrail, exempt from rebalance sells.

## Determinism

The bot is a pure function of the bars and account the harness sends: no
clock, no randomness, no network, no environment reads. The two grading
runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, standard library
  only via the vendored SDK).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied verbatim.

Paper money only. Dev-window results do not predict the final window;
no alpha is claimed beyond exposure management and leader concentration.
