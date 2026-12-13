// Sharpest Sprint bot: proven-demand momentum with fast risk exits.
//
// Idea: on pump.fun most curves die within minutes. The ones that pay are the
// minority where many distinct buyers keep pushing SOL in and price holds near
// its recent high. This bot only buys after that demand is already visible on
// the tape (age, distinct buyers, net inflow, price laddering up), starts with
// a small probe, adds only while the position is winning and flow persists,
// and leaves quickly when flow or price breaks. A separate filler lane runs
// tiny round trips early so the 20-coin guardrail is met even in a quiet
// window. Everything is deterministic: no clock, no randomness, no I/O.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tuning knobs -----------------------------------------------------------
const MIN_AGE_SLOTS = 300; // let a curve prove it is not a one-block wonder
const FLOW_WINDOW = 120; // slots of tape used to judge demand
const MIN_DISTINCT_BUYERS = 6;
const MIN_NET_INFLOW_SOL = 1.2;
const MIN_BUY_SELL_RATIO = 2.0;
const MIN_RISE = 0.05; // price vs FLOW_WINDOW ago
const MAX_RISE = 0.9; // already vertical: too late
const NEAR_HIGH = 0.93; // price must sit near the window peak
const MIN_REAL_SOL = 3; // depth needed before the size cap allows a probe
const PROBE_SOL = 0.15;
const ADD_SOL = 0.3;
const MAX_COIN_COST_SOL = 1.2;
const MAX_ADDS = 3;
const ADD_COOLDOWN_SLOTS = 40;
const MAX_EXPOSURE_SOL = 7;
const STOP_RATIO = 0.88; // hard stop at -12% of cost
const TRAIL_ARM = 1.25; // trailing stop arms after +25%
const TRAIL_GIVEBACK = 0.82; // exit if mark falls to 82% of peak mark
const PARTIAL_AT = 2.0; // sell half at 2x
const MAX_HOLD_SLOTS = 2500;
const STALE_SLOTS = 200; // no trades for this long: leave
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10000;

// Filler lane: tiny round trips that exist only to clear the 20-coin bar.
const FILLER_SOL = 0.03;
const FILLER_MIN_AGE = 100;
const FILLER_EXIT_UP = 1.06;
const FILLER_EXIT_DOWN = 0.94;
const FILLER_MAX_HOLD = 150;
const ROUND_TRIP_TARGET = 20;

interface TapePrint {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  createdSlot: number;
  creator: string;
  prints: TapePrint[];
  peakPrice: number;
  lastTradeSlot: number;
  dead: boolean;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  adds: number;
  lastAddSlot: number;
  partialDone: boolean;
  filler: boolean;
  boughtSol: number;
}

const watch = new Map<string, CoinWatch>();
const meta = new Map<string, PositionMeta>();
const pendingBuy = new Map<string, { filler: boolean; slot: number }>();
const pendingSell = new Set<string>();
const roundTripped = new Set<string>();
const boughtOnce = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

interface Flow {
  netSol: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  creatorSoldSol: number;
  priceThen: number;
  peak: number;
}

function flowOf(w: CoinWatch, now: number, window: number): Flow {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let creatorSoldSol = 0;
  let peak = 0;
  const buyers = new Set<string>();
  for (const p of w.prints) {
    if (p.slot < from) continue;
    buySol += p.buySol;
    sellSol += p.sellSol;
    if (p.buySol > 0) buyers.add(p.user);
    if (p.sellSol > 0 && p.user === w.creator) creatorSoldSol += p.sellSol;
    if (p.price > peak) peak = p.price;
  }
  let priceThen = 0;
  for (let i = w.prints.length - 1; i >= 0; i--) {
    if (w.prints[i].slot <= from) {
      priceThen = w.prints[i].price;
      break;
    }
  }
  if (priceThen === 0 && w.prints.length > 0) priceThen = w.prints[0].price;
  return { netSol: buySol - sellSol, buySol, sellSol, buyers: buyers.size, creatorSoldSol, priceThen, peak };
}

function demandScore(w: CoinWatch, now: number, price: number): number {
  // Returns -1 when the coin does not qualify; otherwise a ranking score.
  const age = now - w.createdSlot;
  if (age < MIN_AGE_SLOTS) return -1;
  if (w.prints.length < 12) return -1;
  if (now - w.lastTradeSlot > 30) return -1; // tape went quiet
  const f = flowOf(w, now, FLOW_WINDOW);
  if (f.buyers < MIN_DISTINCT_BUYERS) return -1;
  if (f.netSol < MIN_NET_INFLOW_SOL) return -1;
  if (f.buySol < MIN_BUY_SELL_RATIO * Math.max(f.sellSol, 0.01)) return -1;
  if (f.creatorSoldSol > 0.5) return -1; // creator is dumping
  if (f.priceThen <= 0 || price <= 0) return -1;
  const rise = price / f.priceThen - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return -1;
  if (f.peak > 0 && price < NEAR_HIGH * f.peak) return -1;
  return f.netSol * f.buyers * (1 + rise);
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // --- fold fills into our bookkeeping -----------------------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const pb = pendingBuy.get(fill.client_id);
        pendingBuy.delete(fill.client_id);
        if (fill.status === 'filled') {
          boughtOnce.add(fill.mint);
          const m = meta.get(fill.mint) ?? {
            entrySlot: now,
            peakRatio: 1,
            adds: 0,
            lastAddSlot: -1e9,
            partialDone: false,
            filler: pb?.filler ?? false,
            boughtSol: 0,
          };
          m.boughtSol += Number(BigInt(fill.quote_lamports)) / SOL;
          if (pb && !pb.filler && m.boughtSol > 0 && meta.has(fill.mint)) m.adds += 1;
          meta.set(fill.mint, m);
        }
      } else {
        pendingSell.delete(fill.client_id);
        if (fill.status === 'filled' && boughtOnce.has(fill.mint)) {
          if (!state.positions.has(fill.mint)) {
            roundTripped.add(fill.mint);
            meta.delete(fill.mint);
          }
        }
      }
    }

    // --- fold events into the tape -----------------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watch.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          prints: [],
          peakPrice: 0,
          lastTradeSlot: e.slot,
          dead: false,
        });
      } else if (e.event === 'TradeEvent') {
        let w = watch.get(e.mint);
        if (!w) {
          w = { createdSlot: e.slot, creator: e.creator, prints: [], peakPrice: 0, lastTradeSlot: e.slot, dead: false };
          watch.set(e.mint, w);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        w.prints.push({
          slot: e.slot,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          user: e.user,
          price,
        });
        if (w.prints.length > 400) w.prints.splice(0, w.prints.length - 400);
        if (price > w.peakPrice) w.peakPrice = price;
        w.lastTradeSlot = e.slot;
        touched.add(e.mint);
      } else {
        const w = watch.get(e.mint);
        if (w) w.dead = true;
      }
    }

    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    let exposure = 0;
    for (const [, h] of state.positions) exposure += Number(h.cost_lamports) / SOL;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposure += Number(BigInt(p.order.quote_lamports)) / SOL;
    }
    const sellPendingMints = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') sellPendingMints.add(p.order.mint);
    const buyPendingMints = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') buyPendingMints.add(p.order.mint);

    const pushBuy = (mint: string, sol: number, filler: boolean): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(sol * SOL));
      if (amount > cap) amount = cap;
      if (amount < 10_000_000n) return false; // below the round-trip minimum
      if (free < amount + tx) return false;
      const id = state.clientId();
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
      pendingBuy.set(id, { filler, slot: now });
      free -= amount + tx;
      exposure += Number(amount) / SOL;
      return true;
    };

    const pushSell = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (tokens <= 0n || sellPendingMints.has(mint)) return false;
      if (free < tx) return false;
      const id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id });
      pendingSell.add(id);
      sellPendingMints.add(mint);
      free -= tx;
      return true;
    };

    // --- exits first ---------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const m = meta.get(mint) ?? {
        entrySlot: now, peakRatio: 1, adds: 0, lastAddSlot: -1e9, partialDone: false, filler: false, boughtSol: 0,
      };
      meta.set(mint, m);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mark = Number(holding.token_amount) * price;
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? mark / cost : 1;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = now - m.entrySlot;
      const w = watch.get(mint);

      let exitAll = false;
      if (m.filler) {
        if (ratio >= FILLER_EXIT_UP || ratio <= FILLER_EXIT_DOWN || held >= FILLER_MAX_HOLD) exitAll = true;
      } else {
        if (ratio <= STOP_RATIO) exitAll = true;
        else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) exitAll = true;
        else if (held >= MAX_HOLD_SLOTS) exitAll = true;
        else if (w && now - w.lastTradeSlot >= STALE_SLOTS && held >= 300) exitAll = true;
        else if (w) {
          const f = flowOf(w, now, 60);
          if (f.netSol < 0 && f.priceThen > 0 && price < 0.96 * f.priceThen) exitAll = true;
          if (f.creatorSoldSol > 1) exitAll = true;
        }
      }
      if (exitAll) {
        pushSell(mint, holding.token_amount);
        continue;
      }
      if (!m.filler && !m.partialDone && ratio >= PARTIAL_AT) {
        if (pushSell(mint, holding.token_amount / 2n)) m.partialDone = true;
        continue;
      }
      // Pyramid: only into strength, only while flow persists.
      if (
        !m.filler &&
        m.adds < MAX_ADDS &&
        ratio >= 1.12 &&
        now - m.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
        Number(holding.cost_lamports) / SOL < MAX_COIN_COST_SOL &&
        exposure < MAX_EXPOSURE_SOL &&
        !buyPendingMints.has(mint) &&
        w
      ) {
        const f = flowOf(w, now, 60);
        if (f.netSol >= 0.5 && f.buyers >= 3 && f.creatorSoldSol <= 0.5) {
          if (pushBuy(mint, ADD_SOL, false)) m.lastAddSlot = now;
        }
      }
    }

    // --- momentum entries ----------------------------------------------------
    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    let slotsLeft = caps.max_open_positions - committed;
    if (slotsLeft > 0 && exposure < MAX_EXPOSURE_SOL) {
      const cands: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || buyPendingMints.has(mint)) continue;
        const w = watch.get(mint);
        const curve = state.curves.get(mint);
        if (!w || !curve || curve.complete || w.dead) continue;
        if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const score = demandScore(w, now, price);
        if (score > 0) cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (slotsLeft <= 0 || exposure >= MAX_EXPOSURE_SOL) break;
        if (pushBuy(c.mint, PROBE_SOL, false)) slotsLeft -= 1;
      }
    }

    // --- filler lane until the round-trip bar is cleared ---------------------
    const coverage = roundTripped.size + [...meta.values()].filter((m) => m.filler).length;
    if (coverage < ROUND_TRIP_TARGET && slotsLeft > 0) {
      const cands: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || buyPendingMints.has(mint) || roundTripped.has(mint)) continue;
        const w = watch.get(mint);
        const curve = state.curves.get(mint);
        if (!w || !curve || curve.complete || w.dead) continue;
        if (now - w.createdSlot < FILLER_MIN_AGE) continue;
        if (w.prints.length < 5) continue;
        if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
        const f = flowOf(w, now, 60);
        if (f.netSol < 0) continue;
        cands.push({ mint, score: f.netSol + f.buyers });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (slotsLeft <= 0) break;
        if (coverage + orders.filter((o) => o.side === 'buy').length >= ROUND_TRIP_TARGET) break;
        if (pushBuy(c.mint, FILLER_SOL, true)) slotsLeft -= 1;
      }
    }

    return orders;
  },
});
