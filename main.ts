// Polar Night SOL Hourly Sprint entry: half-light starter, then 12-bar momentum rotation.
//
// The final window is 72 hourly bars recorded after entries close, long only, no leverage,
// 25% max weight per name, ~15 bps all-in cost per side, and a prize only for beating the
// equal-weight buy-and-hold baseline. The design therefore keeps real market exposure from
// the first bar (cash is a guaranteed loss to buy-and-hold in a rally) while concentrating
// into whatever is actually trending once a few bars of evidence exist:
//
// - Cold start: on the first tradeable bar, half of equity is spread equally over every
//   priced symbol. Half, not all: the first day is traded blind, and halving the blind book
//   halves both the rally insurance and the uncompensated drawdown. With warm-up history
//   there is no blind book at all; the rotation below runs immediately.
// - Rotation every 12 bars (six decision points in a 72-bar window): each symbol is scored
//   by the mean of its trailing 12-bar and 24-bar returns (shorter when history is short,
//   minimum 6 bars). The target book is the top 4 symbols with a positive score, each sized
//   to 24% of equity (just under the weight cap), so a trending window runs ~96% invested
//   in its four strongest names instead of ~14% in everything. A held symbol ranked 5th
//   with a positive score is kept (hysteresis against churn at the boundary). When no score
//   is positive the book goes to cash rather than catching a falling universe.
// - A 6% stop from the average entry price exits a position between rotations, so a name
//   that gaps down mid-cycle is not held for up to 12 bars on a stale ranking. A stopped
//   name may re-enter at the next rotation if it ranks again.
// - Sells fill at the next open and their proceeds cannot fund buys in the same reply, so
//   rotation buys that follow sells are queued for the following bar.
// - Guardrail: at least 8 trades are required. Normal windows trade far more; if fewer than
//   8 fills have landed by bar 54, small slices of two unheld names are bought and sold
//   again around bar 66 purely to clear the minimum.
// - Only symbols with a bar in the current batch are ranked or bought (a stale close must
//   not drive a decision), broken closes never enter the history, and ties break by symbol
//   name. Float64 close ratios only: no clock, environment, network or randomness, so two
//   executions produce byte-identical order logs.

import { BPS, runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const STARTER_BPS = 5000n; // 50% of equity, equal weight, on a cold first bar
const ROTATE_EVERY = 12;
const LOOKBACK_FAST = 12;
const LOOKBACK_SLOW = 24;
const MIN_HISTORY = 6;
const TOP_N = 4;
const KEEP_RANK = 5;
const TARGET_BPS = 2400n; // 24% of equity per target name, under the 25% cap
const TOPUP_BAND_BPS = 300n; // top up only when >3% of equity under target
const STOP_FRACTION = 0.06;
const MAX_SLIPPAGE_BPS = 500;
const MIN_TRADES = 8;
const GUARDRAIL_BUY_BAR = 54;
const GUARDRAIL_SELL_BAR = 66;
// Bookkeeping limits (not strategy parameters): how much close history is retained,
// the dust floor for rotation buys, and the shape of the guardrail round-trip.
const HISTORY_CAP = 48; // closes kept per symbol; scoring needs at most LOOKBACK_SLOW + 1
const MIN_BUY_NOTIONAL = 10_000_000n; // skip rotation-buy dust under $10 (6-decimal quote units)
const GUARDRAIL_WINDOW = 6; // bars after GUARDRAIL_BUY_BAR in which the round-trip may start
const GUARDRAIL_PICKS = 2; // unheld names used for the guardrail round-trip
const GUARDRAIL_SLICE_DIVISOR = 20n; // each guardrail slice is equity / 20 = 5% of equity

const closes = new Map<string, number[]>();
const entryPrice = new Map<string, number>(); // average cost per unit, from position cost/qty
let started = false;
let nextRotate = 0;
let queuedBuys: string[] | null = null;
let filledTrades = 0;
const guardrailHeld = new Set<string>();
const stoppedOut = new Set<string>();

function score(symbol: string): number | null {
  const c = closes.get(symbol);
  if (c === undefined || c.length - 1 < MIN_HISTORY) return null;
  const last = c[c.length - 1]!;
  const leg = (lookback: number): number => last / c[c.length - 1 - Math.min(lookback, c.length - 1)]! - 1;
  const s = (leg(LOOKBACK_FAST) + leg(LOOKBACK_SLOW)) / 2;
  return Number.isFinite(s) ? s : null;
}

const byScore = (a: { s: string; sc: number }, b: { s: string; sc: number }): number =>
  b.sc - a.sc || (a.s < b.s ? -1 : a.s > b.s ? 1 : 0);

// Every order carries the same slippage bound; build them in one place so no call
// site can drift from MAX_SLIPPAGE_BPS or mistype a field name.
const buyOrder = (symbol: string, notional: bigint): BuyInput => ({
  side: 'buy',
  symbol,
  notional_quote_units: notional,
  max_slippage_bps: MAX_SLIPPAGE_BPS,
});
const sellOrder = (symbol: string, qty: bigint): SellInput => ({
  side: 'sell',
  symbol,
  qty,
  max_slippage_bps: MAX_SLIPPAGE_BPS,
});

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const close = Number(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue;
      fresh.add(bar.symbol);
      const c = closes.get(bar.symbol) ?? [];
      c.push(close);
      if (c.length > HISTORY_CAP) c.splice(0, c.length - HISTORY_CAP);
      closes.set(bar.symbol, c);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const universe = state.hello.symbols.map((s) => s.symbol).filter((s) => fresh.has(s));

    // Refresh average entry prices (cost includes fees) for the stop check.
    for (const [symbol, held] of state.positions) {
      if (held.qty > 0n) entryPrice.set(symbol, Number(held.cost) / Number(held.qty));
    }
    for (const symbol of [...entryPrice.keys()]) {
      if (!state.positions.has(symbol)) entryPrice.delete(symbol);
    }

    const buysFor = (symbols: string[]): BuyInput[] => {
      const orders: BuyInput[] = [];
      const target = (TARGET_BPS * state.equity) / BPS;
      const band = (TOPUP_BAND_BPS * state.equity) / BPS;
      let cash = state.cash;
      let openSlots = caps.max_open_positions - state.positions.size;
      for (const symbol of symbols) {
        if (orders.length >= caps.max_orders_per_bar) break;
        if (!fresh.has(symbol)) continue;
        const held = state.positions.get(symbol);
        if (held === undefined && openSlots <= 0) continue;
        const current = held === undefined ? 0n : state.value(symbol, held.qty);
        if (held !== undefined && current >= target - band) continue;
        let slice = target - current;
        const room = state.weightRoom(symbol);
        if (slice > room) slice = room;
        if (slice > cash) slice = cash;
        if (slice < minNotional || slice < MIN_BUY_NOTIONAL) continue; // skip dust under $10
        orders.push(buyOrder(symbol, slice));
        cash -= slice;
        if (held === undefined) openSlots--;
      }
      return orders;
    };

    // First tradeable bar.
    if (!started) {
      started = true;
      const history = Math.max(0, ...universe.map((s) => closes.get(s)?.length ?? 0));
      if (history <= 1 && universe.length > 0) {
        nextRotate = ROTATE_EVERY;
        const names = universe.slice(0, Math.min(caps.max_orders_per_bar, caps.max_open_positions));
        let slice = (STARTER_BPS * state.equity) / BPS / BigInt(names.length);
        const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        if (slice > byWeight) slice = byWeight;
        const byCash = state.cash / BigInt(names.length);
        if (slice > byCash) slice = byCash;
        if (slice >= minNotional && slice > 0n) {
          return names.map((symbol): BuyInput => buyOrder(symbol, slice));
        }
      }
      nextRotate = 0;
    }

    if (queuedBuys !== null) {
      const orders = buysFor(queuedBuys);
      queuedBuys = null;
      return orders;
    }

    // Guardrail round-trip, only in a window too quiet to clear the trade minimum alone.
    if (rel >= GUARDRAIL_BUY_BAR && rel < GUARDRAIL_BUY_BAR + GUARDRAIL_WINDOW && guardrailHeld.size === 0 && filledTrades < MIN_TRADES) {
      const picks = universe
        .filter((s) => !state.positions.has(s))
        .map((s) => ({ s, sc: score(s) ?? 0 }))
        .sort(byScore)
        .slice(0, Math.min(GUARDRAIL_PICKS, caps.max_orders_per_bar, caps.max_open_positions - state.positions.size))
        .map((x) => x.s);
      const orders: BuyInput[] = [];
      let cash = state.cash;
      for (const symbol of picks) {
        let slice = state.equity / GUARDRAIL_SLICE_DIVISOR; // 5% of equity each
        const room = state.weightRoom(symbol);
        if (slice > room) slice = room;
        if (slice > cash) slice = cash;
        if (slice < minNotional || slice <= 0n) break;
        orders.push(buyOrder(symbol, slice));
        guardrailHeld.add(symbol);
        cash -= slice;
      }
      if (orders.length > 0) return orders;
    }
    if (rel >= GUARDRAIL_SELL_BAR && guardrailHeld.size > 0) {
      const orders: SellInput[] = [];
      for (const symbol of guardrailHeld) {
        const held = state.positions.get(symbol);
        if (held !== undefined) orders.push(sellOrder(symbol, held.qty));
      }
      guardrailHeld.clear();
      if (orders.length > 0) return orders;
    }

    // Stop-loss between rotations.
    if (rel < nextRotate) {
      const stops: SellInput[] = [];
      for (const [symbol, held] of state.positions) {
        if (!fresh.has(symbol) || guardrailHeld.has(symbol)) continue;
        const entry = entryPrice.get(symbol);
        const c = closes.get(symbol);
        if (entry === undefined || c === undefined || c.length === 0) continue;
        // entryPrice is cost/qty in mixed units; compare via position value vs cost instead:
        // value < cost * (1 - stop) is the same test, in quote units.
        const value = state.value(symbol, held.qty);
        if (Number(value) < Number(held.cost) * (1 - STOP_FRACTION)) {
          stops.push(sellOrder(symbol, held.qty));
          stoppedOut.add(symbol);
        }
      }
      return stops.slice(0, caps.max_orders_per_bar) as OrderInput[];
    }

    // Rotation.
    nextRotate = rel + ROTATE_EVERY;
    stoppedOut.clear();
    const scored = universe
      .map((s) => ({ s, sc: score(s) }))
      .filter((x): x is { s: string; sc: number } => x.sc !== null)
      .sort(byScore);
    if (scored.length === 0) return [];

    const keep = scored
      .slice(0, KEEP_RANK)
      .filter((x) => state.positions.has(x.s) && x.sc > 0)
      .map((x) => x.s);
    const entrants = scored.filter((x) => !keep.includes(x.s) && x.sc > 0).map((x) => x.s);
    const target = [...keep, ...entrants].slice(0, TOP_N);

    const sells: SellInput[] = [...state.positions]
      .filter(([symbol]) => !target.includes(symbol) && !guardrailHeld.has(symbol))
      .map(([symbol, p]) => sellOrder(symbol, p.qty));

    if (sells.length > 0) {
      if (target.length > 0) queuedBuys = target; // proceeds land next bar; buys follow then
      return sells.slice(0, caps.max_orders_per_bar) as OrderInput[];
    }
    return buysFor(target);
  },
});
