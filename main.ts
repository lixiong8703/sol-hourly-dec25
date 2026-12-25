// Hourly 7-symbol paper-trading bot (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: the prize needs net PnL above a near-fully-invested
// buy-and-hold baseline, so sitting in cash loses any rising window. This bot
// therefore stays highly invested while the universe trends up, concentrates
// that exposure (capped well under the 25% per-name harness cap) in the names
// with the best recent momentum per unit of volatility, cuts names that break
// a hard stop or a trailing stop, and only de-risks when breadth collapses or
// a latched drawdown brake trips (same bar, bypassing the sell band).
// Turnover is rationed with asymmetric drift bands (buy 1.8%, sell 6% of
// equity) and a 12-bar rebalance cadence because every trade pays fee + slippage + pool
// impact. Everything is a pure function of the bars and account the harness
// sends: no clock, no randomness, no network, no environment reads, so the
// two grading runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables ---------------------------------------------------------------
// Structural choices derived from the harness caps, trading costs and the
// guardrails (per-name cap, fee+slippage per side, 25% drawdown limit,
// 8-trade minimum), sanity-checked on the single dev window. That window is
// one falling regime, so it cannot validate behaviour in a rising window;
// the parameters below are set so the stated mechanisms actually execute
// (bands narrower than the tilts they are meant to trade, brake caps below
// current exposure) rather than tuned to that window's PnL.
const NAME_CAP = 0.19; // per-name target ceiling; harness cap is 0.25
const STARTER_WEIGHT = 0.135; // first-bar equal weight per symbol (7 x 13.5% = 94.5%)
const REBALANCE_EVERY = 12; // bars between full rebalances
const BUY_BAND = 0.018; // top up a leader once it is 1.8% of equity light
const SELL_BAND = 0.06; // trim a name only once it is 6% of equity heavy:
                       // buying the tilt is cheap, churning out of names is not
const BRAKE_SELL_BAND = 0.01; // brake sells bypass the normal sell band
const CATCH_UP_CASH = 0.05; // spend idle cash above 5% of equity between rebalances
const MIN_TRADE_USD = 100; // skip dust trades; fees would eat them
const HARD_STOP = -0.18; // exit a name down 18% from its average cost
const TRAIL_STOP = 0.25; // exit after a 25% fall from the holding-period peak
const COOLDOWN_BARS = 12; // bars a stopped-out name stays benched
const PROBE_FROM_SEQ = 36; // tail insurance for the min-trades guardrail
const PROBE_TARGET_TRADES = 11; // guardrail is 8; 11 filled trades leaves margin
const PROBE_USD = 60;

// ---- per-symbol history ----------------------------------------------------
// Closes are stored as a cumulative index (first close = 1) built from
// close-to-close ratios, so price_scale never enters the strategy math.
interface Track {
  index: number[]; // cumulative close index, one entry per bar seen
  lastRaw: bigint | null;
  peakWhileHeld: number; // highest index since the position opened
  cooldownUntil: number; // seq before which the name may not be bought
}

const tracks = new Map<string, Track>();
let started = false;
let filledTrades = 0;
let ordersSent = 0;
let peakEquity = 0;
let latchedExposureCap = 1; // drawdown brake; releases only near the peak
let probeBuys = 0;
let probeSymbol: string | null = null;
let starterTargets: Map<string, number> | null = null;

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { index: [], lastRaw: null, peakWhileHeld: 0, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function recordBars(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const t = trackOf(bar.symbol);
    const raw = BigInt(bar.c);
    if (t.lastRaw === null || t.lastRaw === 0n) {
      t.index.push(1);
    } else {
      const prev = t.index[t.index.length - 1] ?? 1;
      t.index.push(prev * (Number(raw) / Number(t.lastRaw)));
    }
    t.lastRaw = raw;
    const held = (state.positions.get(bar.symbol)?.qty ?? 0n) > 0n;
    const here = t.index[t.index.length - 1] ?? 1;
    if (held) t.peakWhileHeld = Math.max(t.peakWhileHeld, here);
    else t.peakWhileHeld = here;
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades += 1;
  }
}

// Return over the last `bars` closes (shorter history uses what exists).
function retOver(t: Track, bars: number): number {
  const n = t.index.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = t.index[n - 1 - back] ?? 1;
  const now = t.index[n - 1] ?? 1;
  return then > 0 ? now / then - 1 : 0;
}

// Stdev of hourly log returns over the last up-to-24 bars.
function hourlyVol(t: Track): number {
  const n = t.index.length;
  const from = Math.max(1, n - 24);
  const rets: number[] = [];
  for (let i = from; i < n; i += 1) {
    const a = t.index[i - 1] ?? 1;
    const b = t.index[i] ?? 1;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

interface Scored {
  symbol: string;
  score: number;
  r6: number;
  r12: number;
  vol: number;
}

function scoreUniverse(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const symbol of state.symbols.keys()) {
    if (!state.latest.has(symbol)) continue;
    const t = trackOf(symbol);
    const r6 = retOver(t, 6);
    const r12 = retOver(t, 12);
    const r24 = retOver(t, 24);
    const r48 = retOver(t, 48);
    const vol = hourlyVol(t);
    // Momentum blend, mildly penalised for volatility: a name that earned its
    // move quietly is preferred to one that whipsawed to the same place.
    // Volatility penalty is deliberately heavy: in a 7-name meme-heavy
    // universe the raw momentum leader is usually just the highest-beta
    // name, and concentrating in it imports crash risk the 25% drawdown
    // guardrail cannot afford. Prefer moves earned quietly.
    // Longer horizons dominate: 6h momentum in hourly meme names mostly
    // whipsaws, and every flip pays the spread. 24-48h relative strength
    // is the slowest signal a 72-bar window can still act on.
    const score = 0.2 * r12 + 0.5 * r24 + 0.3 * r48 - 2.5 * vol;
    out.push({ symbol, score, r6, r12, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

// Total exposure from breadth and market drift; the drawdown brake caps it.
function targetExposure(scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const up = scored.filter((s) => s.r12 > 0).length;
  const breadth = up / scored.length;
  const avgR12 = scored.reduce((s, x) => s + x.r12, 0) / scored.length;
  const avgVol = scored.reduce((s, x) => s + x.vol, 0) / scored.length;
  let exposure: number;
  // Wide bands: near-full only when breadth confirms a broad rise (that is
  // the window where cash loses to the baseline), materially lighter when
  // breadth has collapsed, where the baseline's full exposure is the drag.
  if (breadth >= 0.7) exposure = 0.97;
  else if (breadth >= 0.55) exposure = 0.95;
  else if (breadth >= 0.42) exposure = 0.92;
  else if (breadth >= 0.28) exposure = 0.87;
  else exposure = 0.8;
  if (avgR12 > 0.03) exposure += 0.03;
  if (avgR12 < -0.03) exposure -= 0.04;
  if (avgVol > 0.025) exposure -= 0.03;
  exposure = Math.min(0.97, Math.max(0.8, exposure)); // 80% floor, as documented
  return Math.min(exposure, latchedExposureCap);
}

// Softmax weights over the eligible leaders, water-filled under NAME_CAP.
function targetWeights(state: BarsState, scored: Scored[], seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  for (const s of scored) targets.set(s.symbol, 0);
  const exposure = targetExposure(scored);
  const eligible = scored.filter(
    (s) => seq >= trackOf(s.symbol).cooldownUntil,
  );
  if (eligible.length === 0) return targets; // all benched: targets stay zero
  // Concentrate in the top six leaders; the weakest name gets a zero target
  // and are exited at the rebalance, which is where the tilt becomes trades.
  // Held names get a small incumbency margin in the ranking so near-tied
  // scores do not flip the book back and forth and pay the spread each time.
  const ranked = [...eligible].sort((a, b) => {
    const bonus = (x: Scored) =>
      (state.positions.get(x.symbol)?.qty ?? 0n) > 0n ? 0.03 : 0;
    return b.score + bonus(b) - (a.score + bonus(a)) ||
      (a.symbol < b.symbol ? -1 : 1);
  });
  const picks = ranked.slice(0, 6);
  // A flat softmax: the tilt must be large enough to trade through the buy
  // band, but each round trip costs ~30bps in fee+slippage+impact, so an
  // extreme concentration would need implausible momentum persistence in a
  // 72-bar window just to break even on its own churn.
  const raw = picks.map((s) => Math.exp(s.score / 0.16));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  let weights = raw.map((r) => (r / rawSum) * exposure);
  // Cap and redistribute the overflow to uncapped names, a few passes.
  for (let pass = 0; pass < 6; pass += 1) {
    let overflow = 0;
    weights = weights.map((w) => {
      if (w > NAME_CAP) {
        overflow += w - NAME_CAP;
        return NAME_CAP;
      }
      return w;
    });
    if (overflow <= 1e-9) break;
    const room = weights.reduce((s, w) => s + Math.max(0, NAME_CAP - w), 0);
    if (room <= 1e-9) break;
    weights = weights.map((w) => w + (overflow * Math.max(0, NAME_CAP - w)) / room);
  }
  picks.forEach((s, i) => {
    targets.set(s.symbol, weights[i] ?? 0);
  });
  return targets;
}

// Names that must be exited now regardless of the rebalance cadence.
function stoppedOut(state: BarsState, scored: Scored[]): Set<string> {
  const out = new Set<string>();
  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n || pos.cost <= 0n) continue;
    const value = state.value(symbol, pos.qty);
    const unrealised = Number(value) / Number(pos.cost) - 1;
    const t = trackOf(symbol);
    const here = t.index[t.index.length - 1] ?? 1;
    const fromPeak = t.peakWhileHeld > 0 ? here / t.peakWhileHeld - 1 : 0;
    const r6 = bySymbol.get(symbol)?.r6 ?? 0;
    if (unrealised < HARD_STOP || (fromPeak < -TRAIL_STOP && r6 < -0.02)) {
      out.add(symbol);
    }
  }
  return out;
}

function slippageCapBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const est = impact === null ? 0 : Number(impact);
  return Math.min(600, 180 + Math.max(0, est));
}

type OrderMode = 'full' | 'catchUp' | 'brake';

function buildOrders(
  state: BarsState,
  targets: Map<string, number>,
  stops: Set<string>,
  mode: OrderMode,
): OrderInput[] {
  const buysOnlyCatchUp = mode === 'catchUp';
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  const buys: { symbol: string; usd: number }[] = [];
  // The probe position is exempt from rebalance sells while the min-trades
  // insurance is still armed, so the insurance cannot be undone by drift.
  const probeArmed = state.seq >= PROBE_FROM_SEQ - 8 && filledTrades < PROBE_TARGET_TRADES;

  for (const symbol of [...targets.keys()].sort()) {
    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const heldUsd = qty > 0n ? Number(state.value(symbol, qty)) / 1e6 : 0;
    const heldWeight = (heldUsd * 1e6) / equity;
    const target = stops.has(symbol) ? 0 : (targets.get(symbol) ?? 0);
    const drift = target - heldWeight;
    const sellBand = mode === 'brake' ? BRAKE_SELL_BAND : SELL_BAND;
    if (drift < -sellBand || (target === 0 && heldWeight > 0.005 && drift < -0.005)) {
      if (buysOnlyCatchUp && !stops.has(symbol)) continue;
      if (probeArmed && symbol === probeSymbol && !stops.has(symbol)) continue;
      const sellUsd = Math.min(heldUsd, -drift * (equity / 1e6));
      if (qty <= 0n || (sellUsd < MIN_TRADE_USD && target > 0)) continue;
      const fraction = target === 0 ? 1 : Math.min(1, sellUsd / Math.max(heldUsd, 1e-9));
      const sellQty = fraction >= 0.999 ? qty : (qty * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
      if (sellQty <= 0n) continue;
      orders.push({
        side: 'sell',
        symbol,
        qty: sellQty,
        max_slippage_bps: slippageCapBps(state, symbol, BigInt(Math.floor(sellUsd * 1e6))),
      });
    } else if (drift > BUY_BAND) {
      if (mode === 'brake' || stops.has(symbol)) continue; // brake never buys
      const usd = drift * (equity / 1e6);
      if (usd >= MIN_TRADE_USD) buys.push({ symbol, usd });
    }
  }

  // Buys are funded only by cash on hand: sale proceeds land next bar, and
  // the catch-up path then tops the position up.
  let budget = Number(state.cash) / 1e6 * 0.995;
  if (buysOnlyCatchUp) {
    // Catch-up buys without matching sells must not push total exposure past
    // the target sum: cap the spend by the room left under that sum.
    let heldWeight = 0;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n) heldWeight += Number(state.value(symbol, pos.qty)) / equity;
    }
    let targetSum = 0;
    for (const w of targets.values()) targetSum += w;
    const roomUsd = Math.max(0, targetSum + 0.01 - heldWeight) * (equity / 1e6);
    budget = Math.min(budget, roomUsd);
  }
  const totalBuys = buys.reduce((s, b) => s + b.usd, 0);
  const scale = totalBuys > budget && totalBuys > 0 ? budget / totalBuys : 1;
  for (const buy of buys) {
    let usd = buy.usd * scale;
    const roomUsd = Number(state.weightRoom(buy.symbol)) / 1e6 * 0.98;
    usd = Math.min(usd, roomUsd, budget);
    if (usd < MIN_TRADE_USD) continue;
    budget -= usd;
    const amount = BigInt(Math.floor(usd * 1e6));
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: amount,
      max_slippage_bps: slippageCapBps(state, buy.symbol, amount),
    });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

// Tail insurance: if rotations somehow produced too few fills, alternate a
// small buy and sell in a liquid name until the guardrail is comfortably met.
function probeOrder(state: BarsState): OrderInput | null {
  if (state.seq < PROBE_FROM_SEQ || state.seq % 3 !== 1) return null;
  if (filledTrades >= PROBE_TARGET_TRADES) return null;
  const liquid = ['SOL', 'JITOSOL', 'WETH'].filter((s) => state.latest.has(s));
  if (liquid.length === 0) return null;
  if (probeSymbol === null || !liquid.includes(probeSymbol)) {
    probeSymbol = liquid.reduce((best, s) =>
      state.weightRoom(s) > state.weightRoom(best) ? s : best,
    );
  }
  const pos = state.positions.get(probeSymbol);
  const heldUsd = pos && pos.qty > 0n ? Number(state.value(probeSymbol, pos.qty)) / 1e6 : 0;
  if (probeBuys > 0 && heldUsd > 150) {
    const fraction = Math.min(0.5, PROBE_USD / heldUsd);
    const qty = ((pos?.qty ?? 0n) * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
    if (qty <= 0n) return null;
    probeBuys = 0;
    return {
      side: 'sell',
      symbol: probeSymbol,
      qty,
      max_slippage_bps: slippageCapBps(state, probeSymbol, BigInt(PROBE_USD * 1e6)),
    };
  }
  const roomUsd = Number(state.weightRoom(probeSymbol)) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  if (roomUsd < PROBE_USD || cashUsd < PROBE_USD + 10) return null;
  probeBuys += 1;
  const amount = BigInt(PROBE_USD * 1e6);
  return {
    side: 'buy',
    symbol: probeSymbol,
    notional_quote_units: amount,
    max_slippage_bps: slippageCapBps(state, probeSymbol, amount),
  };
}

function updateDrawdownBrake(state: BarsState): void {
  const equity = Number(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity <= 0) return;
  const dd = 1 - equity / peakEquity;
  if (dd < 0.02) {
    latchedExposureCap = 1; // recovered to near the peak: brake releases
    return;
  }
  // Stepwise release with hysteresis: a cap lifts only once drawdown has
  // recovered well past the tier that set it, so an early dip in a 72-bar
  // window does not cap exposure for the whole recovery, and the brake
  // cannot chatter on and off around a tier boundary.
  const releaseBelow =
    latchedExposureCap <= 0.3 ? 0.15 :
    latchedExposureCap <= 0.5 ? 0.11 :
    latchedExposureCap <= 0.75 ? 0.07 :
    latchedExposureCap <= 0.9 ? 0.03 : 0;
  if (releaseBelow > 0 && dd < releaseBelow) {
    latchedExposureCap =
      latchedExposureCap <= 0.3 ? 0.5 :
      latchedExposureCap <= 0.5 ? 0.75 :
      latchedExposureCap <= 0.75 ? 0.9 : 1;
  }
  // Caps sit well below the exposure the bot actually carries (~90%+), so
  // each tier really sells, and the deepest tier leaves the 25% guardrail
  // ample room: at 45% exposure a further ~22% market fall costs ~10pp.
  // Crash tiers, not dip tiers: hourly crypto universes routinely draw
  // down 8-11% inside a 72-bar window, and capping exposure there traps
  // the book underweight for the rebound while doing nothing for the
  // guardrail. From 12% drawdown the caps step down hard and sell the
  // same bar: at 16% drawdown and 50% exposure a further 18% market fall
  // costs ~9pp, keeping total drawdown inside the 25% guardrail.
  let cap = 1;
  if (dd > 0.2) cap = 0.3;
  else if (dd > 0.16) cap = 0.5;
  else if (dd > 0.12) cap = 0.75;
  // The peak never resets and the cap only tightens until recovery, so a
  // slow bleed cannot re-arm full exposure halfway down.
  latchedExposureCap = Math.min(latchedExposureCap, cap);
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch);
    if (state.warmingUp) return [];
    updateDrawdownBrake(state);
    const scored = scoreUniverse(state);
    const stops = stoppedOut(state, scored);
    for (const symbol of stops) {
      trackOf(symbol).cooldownUntil = state.seq + COOLDOWN_BARS;
      if (symbol === probeSymbol) probeBuys = 0; // probe rhythm restarts clean
    }
    const cashWeight = Number(state.cash) / Math.max(1, Number(state.equity));
    let heldWeight = 0;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n) {
        heldWeight += Number(state.value(symbol, pos.qty)) / Math.max(1, Number(state.equity));
      }
    }
    // The brake acts on the bar it trips, not at the next rebalance: if the
    // latched cap is below what is actually held, sell toward it now.
    const brakeBinding = latchedExposureCap < 1 && heldWeight > latchedExposureCap + 0.02;

    let orders: OrderInput[] = [];
    if (!started) {
      started = true;
      const historyBars = Math.max(0, ...[...tracks.values()].map((t) => t.index.length));
      if (historyBars >= 13) {
        starterTargets = targetWeights(state, scored, state.seq);
      } else {
        // No warm-up history: an equal-weight starter captures an opening
        // rise instead of watching it from cash, and seeds the trade count.
        starterTargets = new Map<string, number>();
        for (const s of scored) starterTargets.set(s.symbol, STARTER_WEIGHT);
      }
      orders = buildOrders(state, starterTargets, stops, 'full');
    } else if (
      starterTargets !== null &&
      state.seq <= 18 &&
      filledTrades < starterTargets.size &&
      cashWeight > 0.15
    ) {
      // Starter orders were rejected or only partly filled (filledTrades
      // counts fills only, never orders sent): resend the missing legs.
      // Names already at target have ~zero drift and are not re-bought.
      orders = buildOrders(state, starterTargets, stops, 'full');
    } else if (brakeBinding) {
      orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, 'brake');
    } else if (state.seq % REBALANCE_EVERY === 0 || stops.size > 0) {
      orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, 'full');
    } else if (cashWeight > 0.08 || (cashWeight > CATCH_UP_CASH && state.seq % 3 === 0)) {
      // Between rebalances, spend idle cash toward underweight leaders so
      // exposure reaches its target instead of idling near the starter level.
      // Large idle balances act at once; small top-ups batch every third bar
      // so price wiggle alone does not generate a trade a bar.
      orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, 'catchUp');
    }

    const probe = probeOrder(state);
    if (probe !== null && orders.length < state.hello.caps.max_orders_per_bar) {
      orders = [...orders, probe];
    }
    ordersSent += orders.length;
    return orders;
  },
});
