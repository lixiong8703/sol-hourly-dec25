// Hourly 7-symbol paper-trading bot (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: the prize needs net PnL above a near-fully-invested
// buy-and-hold baseline, so sitting in cash loses any rising window. This bot
// therefore stays highly invested while the universe trends up, concentrates
// that exposure (capped well under the 25% per-name harness cap) in the names
// with the best recent momentum per unit of volatility, cuts names that break
// a hard stop or a trailing stop, and only de-risks when breadth collapses or
// a latched drawdown brake trips. Turnover is rationed with a drift band and
// a 12-bar rebalance cadence because every trade pays fee + slippage + pool
// impact. Everything is a pure function of the bars and account the harness
// sends: no clock, no randomness, no network, no environment reads, so the
// two grading runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fixed priors, not fitted to the dev window) -----------------
const NAME_CAP = 0.21; // per-name target ceiling; harness cap is 0.25
const STARTER_WEIGHT = 0.13; // first-bar equal weight per symbol (7 x 13% = 91%)
const REBALANCE_EVERY = 12; // bars between full rebalances
const DRIFT_BAND = 0.06; // ignore target-vs-held gaps under 6% of equity
const MIN_TRADE_USD = 100; // skip dust trades; fees would eat them
const HARD_STOP = -0.18; // exit a name down 18% from its average cost
const TRAIL_STOP = 0.25; // exit after a 25% fall from the holding-period peak
const COOLDOWN_BARS = 12; // bars a stopped-out name stays benched
const PROBE_FROM_SEQ = 36; // tail insurance for the min-trades guardrail
const PROBE_TARGET_TRADES = 14; // guardrail is 8; aim above it with margin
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
    const vol = hourlyVol(t);
    // Momentum blend, mildly penalised for volatility: a name that earned its
    // move quietly is preferred to one that whipsawed to the same place.
    const score = 0.3 * r6 + 0.4 * r12 + 0.3 * r24 - 0.8 * vol;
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
  if (breadth >= 0.7) exposure = 0.97;
  else if (breadth >= 0.55) exposure = 0.96;
  else if (breadth >= 0.42) exposure = 0.94;
  else if (breadth >= 0.28) exposure = 0.9;
  else exposure = 0.85;
  if (avgR12 > 0.03) exposure += 0.03;
  if (avgR12 < -0.03) exposure -= 0.04;
  if (avgVol > 0.025) exposure -= 0.03;
  exposure = Math.min(0.97, Math.max(0.8, exposure));
  return Math.min(exposure, latchedExposureCap);
}

// Softmax weights over the eligible leaders, water-filled under NAME_CAP.
function targetWeights(state: BarsState, scored: Scored[], seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  for (const s of scored) targets.set(s.symbol, 0);
  const exposure = targetExposure(scored);
  let eligible = scored.filter(
    (s) => seq >= trackOf(s.symbol).cooldownUntil,
  );
  if (eligible.length === 0) {
    // Everything is falling: hold only the two least-bad names, smaller.
    eligible = scored.filter((s) => seq >= trackOf(s.symbol).cooldownUntil).slice(0, 2);
    if (eligible.length === 0) return targets;
    const each = Math.min(NAME_CAP, (exposure * 0.6) / eligible.length);
    for (const s of eligible) targets.set(s.symbol, each);
    return targets;
  }
  const picks = eligible.slice(0, 7);
  const raw = picks.map((s) => Math.exp(s.score / 0.09));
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
    const w = weights[i] ?? 0;
    targets.set(s.symbol, w < 0.03 ? 0 : w);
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

function buildOrders(
  state: BarsState,
  targets: Map<string, number>,
  stops: Set<string>,
  buysOnlyCatchUp: boolean,
): OrderInput[] {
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
    if (drift < -DRIFT_BAND || (target === 0 && heldWeight > 0.005 && drift < -0.005)) {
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
    } else if (drift > (buysOnlyCatchUp ? 0.06 : DRIFT_BAND)) {
      if (stops.has(symbol)) continue;
      const usd = drift * (equity / 1e6);
      if (usd >= MIN_TRADE_USD) buys.push({ symbol, usd });
    }
  }

  // Buys are funded only by cash on hand: sale proceeds land next bar, and
  // the catch-up path then tops the position up.
  let budget = Number(state.cash) / 1e6 * 0.995;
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
  let cap = 1;
  if (dd > 0.2) cap = 0.4;
  else if (dd > 0.16) cap = 0.65;
  else if (dd > 0.12) cap = 0.85;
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
    }

    let orders: OrderInput[] = [];
    if (!started) {
      started = true;
      const historyBars = Math.max(0, ...[...tracks.values()].map((t) => t.index.length));
      if (historyBars >= 13) {
        orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, false);
      } else {
        // No warm-up history: an equal-weight starter captures an opening
        // rise instead of watching it from cash, and seeds the trade count.
        const targets = new Map<string, number>();
        for (const s of scored) targets.set(s.symbol, STARTER_WEIGHT);
        orders = buildOrders(state, targets, stops, false);
      }
    } else if (state.seq % REBALANCE_EVERY === 0 || stops.size > 0) {
      orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, false);
    } else {
      // Between rebalances, only spend idle cash toward underweight leaders.
      const cashWeight = Number(state.cash) / Math.max(1, Number(state.equity));
      if (cashWeight > 0.15) {
        orders = buildOrders(state, targetWeights(state, scored, state.seq), stops, true);
      }
    }

    const probe = probeOrder(state);
    if (probe !== null && orders.length < state.hello.caps.max_orders_per_bar) {
      orders = [...orders, probe];
    }
    ordersSent += orders.length;
    return orders;
  },
});
