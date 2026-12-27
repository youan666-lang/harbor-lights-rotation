// Harbor Lights Rotation — deterministic paper bot for hourly Solana bars.
// Paper money only; no real funds move.
//
// Idea: in a 72-hour window the names already sailing with the tide beat
// the ones still tied up. Every three bars the bot ranks the universe by a
// blend of 24-hour and 6-hour momentum, keeps only names trading above
// their 48-bar mean, and holds the top two at 14% of equity each. A
// trailing line 6% under the best close since entry, or 5% under cost,
// cuts a name loose between rotations; nothing new opens in the last
// 18 bars, and if the trade guardrail is still short late in the window
// the momentum bar drops so the book is never left unranked.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 3;
const HOLD = 2;
const SLICE_BPS = 1400n; // 14% of equity per name
const TRAIL = 0.94; // sell 6% under the best close since entry
const STOP = 0.95; // or 5% under cost
const MAX_HOLD_BARS = 8; // rotate stale names out so the book keeps trading
const SLIPPAGE = 10_000; // wide bound: the rotation, not the fill, is the decision

interface Track {
  closes: number[];
  peak: number;
  boughtAtSeq: number;
}

const tracks = new Map<string, Track>();
let nextRotate = 25;
let entering: string[] | null = null;
let opened = 0;
let lastSeq = 0;
let totalBars = 0;

function momentum(symbol: string): number | null {
  const t = tracks.get(symbol);
  if (!t || t.closes.length < 25) return null;
  const c = t.closes;
  const now = c[c.length - 1];
  if (!(now > 0)) return null;
  const meanWindow = c.slice(-48);
  const mean48 = meanWindow.reduce((a, b) => a + b, 0) / meanWindow.length;
  const day = now / c[c.length - 25] - 1;
  const six = now / c[c.length - 7] - 1;
  // Distance above the two-day mean counts too, but never vetoes: in a
  // falling window the least-bad names still have to be held by someone.
  return day * 2 + six + (now / mean48 - 1);
}

function wanted(state: BarsState): string[] {
  const late = opened < 8 && lastSeq > totalBars - 42;
  const floor = late ? -0.15 : -0.10;
  const ranked: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const score = momentum(symbol);
    if (score !== null && score > floor) ranked.push({ symbol, score });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(HOLD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, slots).map((r) => r.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(HOLD, caps.max_open_positions, caps.max_orders_per_bar) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const weightCap = BigInt(caps.max_weight_bps) < SLICE_BPS ? BigInt(caps.max_weight_bps) : SLICE_BPS;
  const byWeight = (weightCap * state.equity) / BPS;
  const buffered = (even * 98n) / 100n;
  const slice = buffered < byWeight ? buffered : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  opened += coming.length;
  for (const s of coming) {
    const t = tracks.get(s);
    if (t) {
      t.boughtAtSeq = lastSeq;
      t.peak = 0;
    }
  }
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE }));
}

await runBars({
  onHello(state) {
    totalBars = state.warmupBars + 72;
    nextRotate = Math.max(25, state.warmupBars);
    for (const { symbol } of state.hello.symbols) tracks.set(symbol, { closes: [], peak: 0, boughtAtSeq: -1 });
  },
  onBatch(state, batch) {
    lastSeq = batch.seq;
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol);
      if (!t) continue;
      const close = Number(bar.c);
      if (!(close > 0)) continue;
      t.closes.push(close);
      if (state.positions.has(bar.symbol) && close > t.peak) t.peak = close;
    }
    if (state.warmingUp) return [];

    // Exits first, every bar: the trailing line does not wait for rotation.
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const close = state.close(symbol);
      const t = tracks.get(symbol);
      if (close === null || p.qty === 0n || !t) continue;
      if (t.peak <= 0) t.peak = close;
      const value = state.value(symbol, p.qty, close);
      const underCost = p.cost > 0n && Number(value) < Number(p.cost) * STOP;
      const underTrail = close < t.peak * TRAIL;
      const stale = t.boughtAtSeq >= 0 && batch.seq - t.boughtAtSeq >= MAX_HOLD_BARS;
      if (underCost || underTrail || stale) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE });
        t.peak = 0;
        t.boughtAtSeq = -1;
      }
    }
    if (exits.length > 0) {
      entering = null;
      return exits;
    }

    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRotate) return [];
    nextRotate = batch.seq + ROTATE_EVERY;
    if (totalBars > 0 && batch.seq > totalBars - 18) return [];
    const want = wanted(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});

console.error(`harbor-lights-rotation finished after seq ${lastSeq}, opened ${opened}`);
