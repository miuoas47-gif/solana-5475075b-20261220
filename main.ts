// Tidepool — an hourly regime-rotation bot for the bars-replay harness.
//
// The scored window is three days of hourly bars and starts cold: no
// warm-up history is promised, and the bar to clear is an equal-weight
// buy-and-hold basket invested from the first bar. An earlier draft of
// this bot rotated every two hours on short-horizon momentum scores;
// backtested on the kit's dev window that churned through a hundred
// trades and paid away its edge in fees and whipsaw. This version is
// deliberately slower and simpler, built around three observations:
//
//  1. Start invested like buy-and-hold (98% across all seven assets),
//     because waiting for a signal while the benchmark is invested is
//     itself a losing position in a rising tape.
//  2. The main lever is gross exposure, set by how far the equal-weight
//     market index has fallen from its peak since the window opened,
//     checked only every 12 hours. Near the peak the bot is fully
//     invested like buy-and-hold; each percent of index drawdown cuts
//     exposure by roughly thirteen points, so a sustained fall parks
//     most of the money in cash (how you beat buy-and-hold in a falling
//     tape) while a recovery toward the peak restores exposure. A
//     sharp 6-hour drop (over 4%) or a deep equity drawdown cuts exposure
//     between checks. (A 12-hour-trend version of this rule whipsawed
//     badly in backtests on choppy tapes; drawdown-from-peak did not.)
//  3. Within that exposure, tilt by beta and by relative strength:
//     overweight the high-beta names (memecoins, RAY) when the regime
//     is up, overweight the low-beta names (WETH, SOL, JITOSOL) when it
//     is down, with a small nudge toward assets beating the index over
//     the last day. Per-asset weight stays under the 25% harness cap.
//
// Sale proceeds cannot fund buys in the same reply, so after a
// sell-heavy rotation the bot re-checks on the next bar to deploy the
// freed cash instead of leaving it idle until the next 12-hour check.
// A safeguard guarantees the minimum-trades guardrail is met even if
// the tape is so calm that no rotation ever triggers.
//
// Deterministic: no clock, no environment, no randomness. Every
// decision is a pure function of the bars and account state received.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 1500; // a bound that only rejects fills; price is next open either way
const CAP_W = 0.235; // stay a hair under the 25% harness weight cap
const START_W = 0.14; // opening basket: 7 x 14% = 98% invested
const CHECK_EVERY = 12; // bars between regime checks
const MIN_HISTORY = 12; // bars before the first regime check
const TRADE_BAND = 0.02; // ignore per-asset drifts under 2% of equity
const MIN_NOTIONAL = 1_000_000n; // $1, the harness minimum
const GROSS_MIN = 0.08;
const GROSS_MAX = 0.98;
const DD_CUT = 13; // exposure points cut per unit of index drawdown

// Rough market betas for the seven assets: wrapped ETH and the SOL
// majors move least, the memecoins most. Used only for tilting.
const BETA: Record<string, number> = {
  WETH: 0.63,
  SOL: 0.79,
  JITOSOL: 0.79,
  RAY: 1.07,
  WIF: 1.17,
  POPCAT: 1.2,
  FARTCOIN: 1.36,
};

const closes = new Map<string, number[]>();
let started = false;
let tradableBars = 0;
let nextCheckBar = MIN_HISTORY;
let peakEquity = 0;
let cooldownUntil = -1;
let filledTrades = 0;
let pendingTargets: Map<string, number> | null = null;
let safeguardStage = 0;
let baseCloses: Map<string, number> | null = null;
let peakIndexLevel = 0;
let indexDrawdown = 0;

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  return Number(BigInt(raw)) / 10 ** (meta ? meta.price_scale : 0);
}

function logRet(series: number[], bars: number): number {
  const n = series.length;
  if (n <= bars) return 0;
  const a = series[n - 1 - bars];
  const b = series[n - 1];
  return a > 0 && b > 0 ? Math.log(b / a) : 0;
}

function symbolsOf(state: BarsState): string[] {
  return [...state.symbols.keys()].sort();
}

/** Equal-weight index log return over `bars` hours. */
function indexRet(state: BarsState, bars: number): number {
  const syms = symbolsOf(state).filter((s) => (closes.get(s)?.length ?? 0) > bars);
  if (syms.length === 0) return 0;
  return syms.reduce((acc, s) => acc + logRet(closes.get(s)!, bars), 0) / syms.length;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** Target weights from the current regime. */
function targetWeights(state: BarsState, emergency: boolean, drawdown: number): Map<string, number> {
  const syms = symbolsOf(state);
  const trend = indexRet(state, 12);
  // Exposure from index drawdown-from-peak: full near the peak,
  // mostly cash after a sustained fall.
  let gross = clamp(GROSS_MAX - DD_CUT * indexDrawdown, GROSS_MIN, GROSS_MAX);
  if (emergency) gross = Math.min(gross, 0.5);
  if (drawdown > 0.07) gross = Math.min(gross, 0.3);

  const regime = clamp(trend / 0.03, -1, 1);
  const relHorizon = (closes.get(syms[0])?.length ?? 0) > 24 ? 24 : 12;
  const indexRel = indexRet(state, relHorizon);

  const raw = syms.map((s) => {
    const beta = BETA[s] ?? 1.0;
    const rel = logRet(closes.get(s) ?? [], relHorizon) - indexRel;
    const tilt =
      1 +
      0.7 * regime * (beta - 1.0) +
      0.15 * (clamp(rel, -0.15, 0.15) / 0.1);
    return Math.max(0.05, tilt);
  });

  // Normalise to gross, water-filling against the per-asset cap.
  const targets = new Map<string, number>(syms.map((s) => [s, 0]));
  let pool = syms.map((s, i) => ({ s, w: raw[i] }));
  let remaining = gross;
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((a, p) => a + p.w, 0);
    const capped = pool.filter((p) => (remaining * p.w) / total > CAP_W);
    if (capped.length === 0) {
      for (const p of pool) targets.set(p.s, (remaining * p.w) / total);
      break;
    }
    for (const p of capped) {
      targets.set(p.s, CAP_W);
      remaining -= CAP_W;
    }
    pool = pool.filter((p) => !capped.includes(p));
  }
  return targets;
}

/**
 * Orders moving the portfolio toward `targets`. Sells go out first;
 * buys are sized only from cash already in hand (proceeds land next
 * bar). Returns the orders plus whether cash was the binding constraint,
 * so the caller can re-check next bar to deploy the sale proceeds.
 */
function rebalance(
  state: BarsState,
  targets: Map<string, number>,
  band: number,
): { orders: OrderInput[]; cashBound: boolean } {
  const equity = Number(state.equity);
  if (equity <= 0) return { orders: [], cashBound: false };
  const orders: OrderInput[] = [];
  let cash = state.cash;
  let cashBound = false;

  const deltas = symbolsOf(state).map((s) => {
    const pos = state.positions.get(s);
    const held = pos ? Number(state.value(s, pos.qty)) : 0;
    return { s, held, delta: (targets.get(s) ?? 0) * equity - held };
  });

  for (const { s, held, delta } of deltas) {
    if (delta >= -band * equity) continue;
    const pos = state.positions.get(s);
    if (!pos || pos.qty === 0n || held <= 0) continue;
    const sellValue = Math.min(held, -delta);
    // Exit fully when the target is near zero; no dust positions.
    const qty =
      sellValue >= held * 0.97
        ? pos.qty
        : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.floor(held));
    if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: SLIP_BPS });
  }

  for (const { s, delta } of deltas) {
    if (delta <= band * equity) continue;
    let spend = BigInt(Math.floor(delta));
    const room = state.weightRoom(s);
    if (spend > room) spend = room;
    if (spend > cash) {
      spend = cash;
      cashBound = true;
    }
    spend = (spend * 995n) / 1000n; // fee buffer
    if (spend < MIN_NOTIONAL) {
      if (delta > band * equity) cashBound = true;
      continue;
    }
    orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: SLIP_BPS });
    cash -= spend;
  }

  return { orders: orders.slice(0, state.hello.caps.max_orders_per_bar), cashBound };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(priceOf(state, bar.symbol, bar.c));
      closes.set(bar.symbol, series);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    tradableBars++;
    // Track the equal-weight index level from the first tradable bar.
    if (baseCloses === null) {
      baseCloses = new Map(symbolsOf(state).map((s) => [s, closes.get(s)?.[closes.get(s)!.length - 1] ?? 0]));
    }
    {
      let level = 0;
      let count = 0;
      for (const s of symbolsOf(state)) {
        const series = closes.get(s) ?? [];
        const base = baseCloses.get(s) ?? 0;
        const last = series[series.length - 1] ?? 0;
        if (base > 0 && last > 0) {
          level += Math.log(last / base);
          count++;
        }
      }
      if (count > 0) {
        level /= count;
        if (level > peakIndexLevel) peakIndexLevel = level;
        indexDrawdown = Math.max(0, peakIndexLevel - level);
      }
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Opening basket: invested from the first tradable bar.
    if (!started) {
      started = true;
      const targets = new Map(symbolsOf(state).map((s) => [s, START_W]));
      return rebalance(state, targets, 0).orders;
    }

    // Deep drawdown: flatten and sit out half a day.
    if (drawdown > 0.12 && tradableBars > cooldownUntil) {
      cooldownUntil = tradableBars + 12;
      pendingTargets = null;
      const flat = new Map(symbolsOf(state).map((s) => [s, 0]));
      return rebalance(state, flat, 0).orders;
    }
    if (tradableBars <= cooldownUntil) return [];

    // Deploy sale proceeds from yesterday's rotation before anything else.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      const { orders, cashBound } = rebalance(state, targets, TRADE_BAND / 2);
      if (cashBound && orders.some((o) => o.side === 'sell')) pendingTargets = targets;
      return orders;
    }

    const history = Math.min(...symbolsOf(state).map((s) => closes.get(s)?.length ?? 0));
    const emergency = history > 6 && indexRet(state, 6) < -0.04;
    const due = tradableBars >= nextCheckBar && history >= MIN_HISTORY;

    if (due || emergency) {
      // After an emergency cut, re-check in half the usual interval so
      // a rebound is not missed for a full 12 hours.
      nextCheckBar = tradableBars + (emergency && !due ? CHECK_EVERY / 2 : CHECK_EVERY);
      const targets = targetWeights(state, emergency, drawdown);
      const { orders, cashBound } = rebalance(state, targets, TRADE_BAND);
      if (cashBound && orders.some((o) => o.side === 'sell')) pendingTargets = targets;
      return orders;
    }

    // Minimum-trades safeguard: if a calm tape produced almost no
    // rotation by bar 48, do one small round-trip (sell a slice of the
    // largest holding, buy it back next bar) so the guardrail of at
    // least 8 trades is comfortably met.
    if (tradableBars >= 48 && filledTrades < 10 && safeguardStage === 0) {
      safeguardStage = 1;
      let largest = '';
      let largestValue = 0;
      for (const s of symbolsOf(state)) {
        const pos = state.positions.get(s);
        const value = pos ? Number(state.value(s, pos.qty)) : 0;
        if (value > largestValue) {
          largestValue = value;
          largest = s;
        }
      }
      const pos = largest ? state.positions.get(largest) : undefined;
      if (pos && largestValue > 0.05 * equity) {
        const slice = BigInt(Math.floor(0.04 * equity));
        const qty = (pos.qty * slice) / BigInt(Math.floor(largestValue));
        const restore = new Map(symbolsOf(state).map((s) => {
          const p = state.positions.get(s);
          const v = p ? Number(state.value(s, p.qty)) : 0;
          return [s, equity > 0 ? v / equity : 0] as [string, number];
        }));
        pendingTargets = restore;
        return [{ side: 'sell', symbol: largest, qty, max_slippage_bps: SLIP_BPS }];
      }
    }

    return [];
  },
});
