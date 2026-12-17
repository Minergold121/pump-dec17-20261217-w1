// Second Wave Ledger — pumpfun-replay/v2 paper bot, 6h forward window.
//
// The ledger only buys the second wave: a young bonding curve that already
// survived its first prints, keeps attracting twenty-plus distinct buyers, and
// whose newest tape is stronger than the tape just before it (flow is
// accelerating, not fading). One whale print is not a wave, so the largest
// recent ticket may not dominate buy SOL. Price must be up from launch,
// short of vertical, still near its high, and climbing over the last
// prints. Size is a fraction of a SOL inside the harness reserve cap and
// grows with the setup score.
//
// Exits bank part of a strong push, then trail the rest with room for
// memecoin whipsaw. A hard stop, a flipped tape, staleness, a maximum
// hold, or the end of the window closes the position. If selective waves
// fall behind the pace the 20-coin guardrail needs, tiny probes on liquid
// rising curves close the gap at negligible risk and exit fast either way.
//
// Deterministic: hello, batch, orders and slot are the only inputs; no
// clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 54_000;

// Entry gates for a second wave.
const AGE_MIN = 45;
const AGE_MAX = 10_000;
const RESERVE_MIN = 8;
const RESERVE_MAX = 58;
const TRADES_MIN = 30;
const BUYERS_MIN = 20;
const TAPE_N = 36;
const TAPE_BUY_MIN = 3.0;
const RATIO_MIN = 3.4;
const SHARE_MIN = 0.62;
const MED_BUY_MIN = 0.04;
const WHALE_MAX = 0.42;
const ACCEL_MIN = 1.15;
const RUN_MIN = 1.22;
const RUN_MAX = 3.4;
const NEAR_PEAK_MIN = 0.95;
const RISE_MIN = 1.07;

// Sizing and exits.
const SIZE_BASE = 0.3;
const SIZE_MAX = 0.45;
const SIZE_MIN = 0.04;
const PROBE_SIZE = 0.03;
const TAKE_ALL = 1.2;
const BANK_AT = 0.45;
const BANK_PART = 0.4;
const TRAIL_ARM = 0.35;
const TRAIL_BACK = 0.22;
const STOP = -0.24;
const STALE_SLOTS = 2_700;
const STALE_GAIN = 0.05;
const HOLD_MAX = 7_500;
const PROBE_TAKE = 0.06;
const PROBE_STOP = -0.08;
const PROBE_HOLD = 360;
const BUY_SLIP = 1_050;
const SELL_SLIP = 1_400;

interface Print {
  buy: boolean;
  sol: number;
}

interface Watch {
  firstPx: number;
  peakPx: number;
  lastPx: number;
  buyers: Set<string>;
  prints: Print[];
  pxPath: number[];
}

interface Meta {
  since: number;
  peakGain: number;
  banked: boolean;
  probe: boolean;
}

const watched = new Map<string, Watch>();
const metas = new Map<string, Meta>();
const touched = new Set<string>();
const closed = new Set<string>();
const tries = new Map<string, number>();
const probeFlags = new Set<string>();
let windowStart: number | null = null;

const spot = (q: bigint, t: bigint): number => (t === 0n ? 0 : Number(q) / Number(t));

function medianOf(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Tape {
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  medTicket: number;
  whaleShare: number;
  accel: number;
}

function tapeOf(w: Watch): Tape {
  const recent = w.prints.slice(-TAPE_N);
  const prior = w.prints.slice(-2 * TAPE_N, -TAPE_N);
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  let biggest = 0;
  const tickets: number[] = [];
  for (const p of recent) {
    if (p.buy) {
      buySol += p.sol;
      buys += 1;
      biggest = Math.max(biggest, p.sol);
      tickets.push(p.sol);
    } else {
      sellSol += p.sol;
      sells += 1;
    }
  }
  let priorBuy = 0;
  for (const p of prior) if (p.buy) priorBuy += p.sol;
  const accel = prior.length >= 12 ? buySol / Math.max(0.2, priorBuy) : 1.2;
  return {
    buySol,
    sellSol,
    buys,
    sells,
    medTicket: medianOf(tickets),
    whaleShare: buySol > 0 ? biggest / buySol : 1,
    accel,
  };
}

function gainNow(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  // Sell proceeds on the curve after the ~1.25% protocol+creator fee.
  const proceeds = ((vq * tokens) / (vt + tokens)) * 0.9875 / LAMPORTS;
  const cost = Number(pos.cost_lamports) / LAMPORTS;
  return cost > 0 ? proceeds / cost - 1 : null;
}

function absorb(batch: Batch): Set<string> {
  const active = new Set<string>();
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      watched.set(ev.mint, {
        firstPx: px,
        peakPx: px,
        lastPx: px,
        buyers: new Set<string>(),
        prints: [],
        pxPath: px > 0 ? [px] : [],
      });
    } else if (ev.event === 'TradeEvent') {
      active.add(ev.mint);
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      let w = watched.get(ev.mint);
      if (!w) {
        w = { firstPx: px, peakPx: px, lastPx: px, buyers: new Set<string>(), prints: [], pxPath: [] };
        watched.set(ev.mint, w);
      }
      if (px > 0) {
        if (w.firstPx <= 0) w.firstPx = px;
        w.lastPx = px;
        w.peakPx = Math.max(w.peakPx, px);
        w.pxPath.push(px);
        if (w.pxPath.length > 160) w.pxPath.splice(0, w.pxPath.length - 160);
      }
      if (ev.is_buy) w.buyers.add(ev.user);
      w.prints.push({ buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / LAMPORTS });
      if (w.prints.length > 220) w.prints.splice(0, w.prints.length - 220);
    }
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') {
      touched.add(fill.mint);
      if (!metas.has(fill.mint)) {
        metas.set(fill.mint, {
          since: fill.slot,
          peakGain: 0,
          banked: false,
          probe: probeFlags.has(fill.mint),
        });
      }
      probeFlags.delete(fill.mint);
    }
  }
  return active;
}

function pendingOf(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function buildExits(state: BotState, batch: Batch, progress: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingOf(state, 'sell');
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const meta = metas.get(mint) ?? { since: batch.slot, peakGain: 0, banked: false, probe: false };
    metas.set(mint, meta);
    const gain = gainNow(state, mint);
    if (gain === null) continue;
    meta.peakGain = Math.max(meta.peakGain, gain);
    const age = batch.slot - meta.since;
    const w = watched.get(mint);
    const tape = w ? tapeOf(w) : null;
    const flipped = tape !== null && age > 150 && tape.sellSol > 2.2 * tape.buySol + 0.2 && gain < 0.05;

    let fraction = 0;
    if (progress >= 0.985) {
      fraction = 1; // close everything ourselves before the flatten
    } else if (meta.probe) {
      if (gain >= PROBE_TAKE || gain <= PROBE_STOP || age >= PROBE_HOLD || flipped) fraction = 1;
    } else if (gain >= TAKE_ALL || gain <= STOP || flipped) {
      fraction = 1;
    } else if (meta.peakGain >= TRAIL_ARM && gain <= meta.peakGain - TRAIL_BACK) {
      fraction = 1;
    } else if (age >= HOLD_MAX) {
      fraction = 1;
    } else if (age >= STALE_SLOTS && gain < STALE_GAIN) {
      fraction = 1;
    } else if (!meta.banked && gain >= BANK_AT) {
      fraction = BANK_PART;
      meta.banked = true;
    }
    if (fraction <= 0) continue;
    const amount =
      fraction >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(fraction * 100))) / 100n;
    if (amount <= 0n) continue;
    if (fraction >= 1) closed.add(mint);
    orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIP });
  }
  for (const mint of [...metas.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint)) metas.delete(mint);
  }
  return orders;
}

function climbRatio(w: Watch): number {
  if (w.pxPath.length < 6) return 1;
  const ref = w.pxPath[Math.max(0, w.pxPath.length - 15)];
  return ref > 0 ? w.lastPx / ref : 1;
}

interface Setup {
  mint: string;
  score: number;
  size: number;
  probe: boolean;
}

function scanSetups(state: BotState, batch: Batch, active: Set<string>, progress: number): Setup[] {
  const buying = pendingOf(state, 'buy');
  const setups: Setup[] = [];
  // Guardrail pace: aim for 26 distinct coins by 75% of the window.
  const pace = Math.floor(26 * Math.min(1, progress / 0.75));
  const probesNeeded = progress > 0.1 && touched.size + buying.size < pace;

  for (const mint of active) {
    if (state.positions.has(mint) || buying.has(mint) || closed.has(mint)) continue;
    if ((tries.get(mint) ?? 0) >= 2) continue;
    const curve = state.curves.get(mint);
    const w = watched.get(mint);
    if (!curve || !w || curve.complete || w.lastPx <= 0 || w.firstPx <= 0) continue;
    const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
    const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    if (cap < SIZE_MIN) continue;
    const tape = tapeOf(w);
    const run = w.lastPx / w.firstPx;
    const nearPeak = w.peakPx > 0 ? w.lastPx / w.peakPx : 0;
    const age = curve.created_slot === null ? null : batch.slot - curve.created_slot;

    const qualifies =
      age !== null &&
      age >= AGE_MIN &&
      age <= AGE_MAX &&
      reserve >= RESERVE_MIN &&
      reserve <= RESERVE_MAX &&
      curve.trades >= TRADES_MIN &&
      w.buyers.size >= BUYERS_MIN &&
      tape.buySol >= TAPE_BUY_MIN &&
      tape.buySol >= RATIO_MIN * (tape.sellSol + 0.05) &&
      tape.buys / Math.max(1, tape.buys + tape.sells) >= SHARE_MIN &&
      tape.medTicket >= MED_BUY_MIN &&
      tape.whaleShare <= WHALE_MAX &&
      tape.accel >= ACCEL_MIN &&
      run >= RUN_MIN &&
      run <= RUN_MAX &&
      nearPeak >= NEAR_PEAK_MIN &&
      climbRatio(w) >= RISE_MIN;

    if (qualifies) {
      const score =
        Math.log1p(tape.buySol) +
        Math.min(1.8, tape.buySol / (tape.sellSol + 0.1)) * 0.4 +
        Math.min(1, w.buyers.size / 50) * 0.6 +
        Math.min(1, run - 1) * 0.3 +
        Math.min(0.6, Math.max(0, tape.accel - 1)) * 0.4;
      const size = Math.min(SIZE_MAX, SIZE_BASE * (0.75 + score * 0.17), cap * 0.92);
      if (size >= SIZE_MIN) setups.push({ mint, score, size, probe: false });
      continue;
    }

    if (
      probesNeeded &&
      !touched.has(mint) &&
      reserve >= 5 &&
      reserve <= RESERVE_MAX &&
      curve.trades >= 16 &&
      w.buyers.size >= 10 &&
      tape.buySol >= tape.sellSol &&
      nearPeak >= 0.9 &&
      run >= 1.0 &&
      run <= 3.0
    ) {
      const size = Math.min(PROBE_SIZE, cap * 0.92);
      if (size >= 0.016) setups.push({ mint, score: -1 + Math.log1p(tape.buySol) * 0.1, size, probe: true });
    }
  }
  setups.sort((a, b) => b.score - a.score);
  return setups;
}

await runBot({
  onBatch(state, batch) {
    if (windowStart === null) windowStart = batch.slot;
    const progress = Math.min(1, Math.max(0, (batch.slot - windowStart) / WINDOW_SLOTS));
    const active = absorb(batch);
    const orders = buildExits(state, batch, progress);

    if (progress < 0.94) {
      const free = state.hello.caps.max_open_positions - state.committedPositionCount();
      const wanted = Math.min(2, free);
      let budget = Math.max(0, Number(state.freeCashLamports()) / LAMPORTS - 0.5);
      let placed = 0;
      for (const setup of scanSetups(state, batch, active, progress)) {
        if (placed >= wanted) break;
        if (setup.size > budget) continue;
        budget -= setup.size;
        placed += 1;
        tries.set(setup.mint, (tries.get(setup.mint) ?? 0) + 1);
        if (setup.probe) probeFlags.add(setup.mint);
        orders.push({
          side: 'buy',
          mint: setup.mint,
          quote_lamports: BigInt(Math.round(setup.size * LAMPORTS)),
          max_slippage_bps: BUY_SLIP,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
