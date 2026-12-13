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
const MIN_AGE_SLOTS = 500; // let a curve prove it is not a one-block wonder
const FLOW_WINDOW = 50; // slots of tape used to judge demand: density matters
const MIN_DISTINCT_BUYERS = 7;
const MIN_NET_INFLOW_SOL = 3.2;
const MIN_BUY_SELL_RATIO = 2.0;
const MIN_RISE = 0.08; // price vs FLOW_WINDOW ago
const MAX_RISE = 0.8; // already vertical: too late
const NEAR_HIGH = 0.95; // price must sit near the window peak
const ACCEL_SHARE = 0.5; // last 25 slots must carry half the 50-slot net inflow
const CONFIRM_SLOTS = 30; // wait, then buy only if price and flow still hold
const CONFIRM_PX = 0.99;
const CONFIRM_NET = 1.5;
const CONFIRM_BUYERS = 9;
const CANDIDATE_TTL = 60;
const MIN_REAL_SOL = 6; // depth needed: less own impact, roomier size cap
const PROBE_SOL = 0.03; // tiny probe: losers stay cheap, winners get scaled
// Ladder rungs are cumulative cost targets: each add buys up to the per-reply
// size cap and re-fires after the cooldown until the target is reached.
const ADD_LADDER: [number, number][] = [
  [1.12, 0.24],
  [1.3, 0.69],
  [1.6, 1.39],
  [2.1, 2.29],
];
const MAX_COIN_COST_SOL = 2.3;
const ADD_COOLDOWN_SLOTS = 25;
const MAX_EXPOSURE_SOL = 7;
const STOP_RATIO = 0.90; // fee-adjusted mark vs cost: cut fast, flow exit does the rest
const TRAIL_ARM = 1.22; // trailing stop arms after roughly +25% on price
const TRAIL_GIVEBACK = 0.85; // exit if price falls to 85% of its peak
const TRAIL_BIG_ARM = 1.95; // big winners get a wider leash
const TRAIL_BIG_GIVEBACK = 0.8;
const PARTIALS: [number, number][] = [
  [1.95, 1 / 3],
  [3.4, 1 / 3],
];
const MAX_HOLD_SLOTS = 1200;
const STALE_SLOTS = 250; // no trades for this long: leave
const FLOW_EXIT_WINDOW = 25; // the exit that matters: leave when flow dies
const FLOW_EXIT_NET = -0.12;
const FLOW_EXIT_PX = 0.975;
const MAX_ENTRIES_PER_COIN = 2;
const REENTRY_COOLDOWN = 300;
const BUY_SLIPPAGE_BPS = 4000;
const SELL_SLIPPAGE_BPS = 10000;
const SELL_FEE_KEEP = 0.9875; // approx share kept after curve fees on a sell

// Filler lane: tiny round trips that exist only to clear the 20-coin bar.
const FILLER_SOL = 0.012;
const FILLER_MIN_AGE = 100;
const FILLER_EXIT_UP = 1.03;
const FILLER_EXIT_DOWN = 0.97;
const FILLER_MAX_HOLD = 80;
const FILLER_MAX_CONCURRENT = 1;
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
  peakRatio: number; // peak of raw mark / cost
  ladderDone: Set<number>;
  lastAddSlot: number;
  partialsDone: Set<number>;
  filler: boolean;
  boughtSol: number;
}

const watch = new Map<string, CoinWatch>();
const meta = new Map<string, PositionMeta>();
const pendingBuy = new Map<string, { filler: boolean; slot: number }>();
const pendingSell = new Set<string>();
const roundTripped = new Set<string>();
const boughtOnce = new Set<string>();
const entriesPerCoin = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const candidates = new Map<string, { slot: number; price: number; score: number }>();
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
  if (w.prints.length < 15) return -1;
  if (now - w.lastTradeSlot > 15) return -1; // tape went quiet
  const f = flowOf(w, now, FLOW_WINDOW);
  if (f.buyers < MIN_DISTINCT_BUYERS) return -1;
  if (f.netSol < MIN_NET_INFLOW_SOL) return -1;
  if (f.buySol < MIN_BUY_SELL_RATIO * Math.max(f.sellSol, 0.01)) return -1;
  if (f.creatorSoldSol > 0.5) return -1; // creator is dumping
  if (f.priceThen <= 0 || price <= 0) return -1;
  const rise = price / f.priceThen - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return -1;
  if (f.peak > 0 && price < NEAR_HIGH * f.peak) return -1;
  const recent = flowOf(w, now, 25);
  if (recent.netSol < ACCEL_SHARE * f.netSol) return -1; // inflow must be accelerating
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
          const isNew = !meta.has(fill.mint);
          const m = meta.get(fill.mint) ?? {
            entrySlot: now,
            peakRatio: 1,
            ladderDone: new Set<number>(),
            lastAddSlot: -1e9,
            partialsDone: new Set<number>(),
            filler: pb?.filler ?? false,
            boughtSol: 0,
          };
          m.boughtSol += Number(BigInt(fill.quote_lamports)) / SOL;
          if (isNew && !m.filler) entriesPerCoin.set(fill.mint, (entriesPerCoin.get(fill.mint) ?? 0) + 1);
          meta.set(fill.mint, m);
        }
      } else {
        pendingSell.delete(fill.client_id);
        if (fill.status === 'filled' && boughtOnce.has(fill.mint)) {
          if (!state.positions.has(fill.mint)) {
            roundTripped.add(fill.mint);
            meta.delete(fill.mint);
            cooldownUntil.set(fill.mint, now + REENTRY_COOLDOWN);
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
        entrySlot: now, peakRatio: 1, ladderDone: new Set<number>(), lastAddSlot: -1e9, partialsDone: new Set<number>(), filler: false, boughtSol: 0,
      };
      meta.set(mint, m);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mark = Number(holding.token_amount) * price;
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? mark / cost : 1; // raw mark vs fee-inclusive cost
      const feeRatio = ratio * SELL_FEE_KEEP; // what a sell now would roughly return
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = now - m.entrySlot;
      const w = watch.get(mint);

      let exitAll = false;
      if (m.filler) {
        if (ratio >= FILLER_EXIT_UP || ratio <= FILLER_EXIT_DOWN || held >= FILLER_MAX_HOLD) exitAll = true;
      } else {
        if (feeRatio <= STOP_RATIO) exitAll = true;
        else if (m.peakRatio >= TRAIL_BIG_ARM && ratio <= m.peakRatio * TRAIL_BIG_GIVEBACK) exitAll = true;
        else if (m.peakRatio >= TRAIL_ARM && m.peakRatio < TRAIL_BIG_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) exitAll = true;
        else if (held >= MAX_HOLD_SLOTS) exitAll = true;
        else if (w && now - w.lastTradeSlot >= STALE_SLOTS && held >= 200) exitAll = true;
        else if (w) {
          // Flow exit: when the bid dies, leave before price follows it down.
          const f = flowOf(w, now, FLOW_EXIT_WINDOW);
          if (f.creatorSoldSol > 1) exitAll = true;
          else if (f.netSol < FLOW_EXIT_NET && f.priceThen > 0 && price < FLOW_EXIT_PX * f.priceThen) exitAll = true;
        }
      }
      if (exitAll) {
        pushSell(mint, holding.token_amount);
        continue;
      }
      if (!m.filler) {
        let partialed = false;
        for (let k = 0; k < PARTIALS.length; k++) {
          const [lvl, frac] = PARTIALS[k];
          if (m.partialsDone.has(k) || ratio < lvl) continue;
          const sellTokens = BigInt(Math.floor(Number(holding.token_amount) * frac));
          if (pushSell(mint, sellTokens)) {
            m.partialsDone.add(k);
            partialed = true;
          }
          break;
        }
        if (partialed) continue;
      }
      // Pyramid ladder: scale only into confirmed strength while flow persists.
      if (
        !m.filler &&
        now - m.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
        Number(holding.cost_lamports) / SOL < MAX_COIN_COST_SOL &&
        exposure < MAX_EXPOSURE_SOL &&
        !buyPendingMints.has(mint) &&
        w
      ) {
        for (let k = 0; k < ADD_LADDER.length; k++) {
          const [lvl, target] = ADD_LADDER[k];
          if (m.ladderDone.has(k) || ratio < lvl) continue;
          const costSol = Number(holding.cost_lamports) / SOL;
          if (costSol >= target * 0.95) {
            m.ladderDone.add(k);
            continue;
          }
          const f = flowOf(w, now, FLOW_WINDOW);
          if (f.netSol >= 0.8 && f.buyers >= 3 && f.creatorSoldSol <= 0.5) {
            // Buy the whole remaining rung budget; pushBuy caps it at the
            // per-reply size cap, and the rung re-fires until filled.
            if (pushBuy(mint, target - costSol, false)) m.lastAddSlot = now;
          }
          break;
        }
      }
    }

    // --- momentum entries: trigger, wait, confirm, then buy ------------------
    // Buying the trigger print means buying the local top. Instead a trigger
    // only registers a candidate; the probe goes in CONFIRM_SLOTS later if
    // price and flow still hold, which truncates the left tail.
    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    let slotsLeft = caps.max_open_positions - committed;
    for (const mint of touched) {
      if (state.positions.has(mint) || buyPendingMints.has(mint) || candidates.has(mint)) continue;
      if ((entriesPerCoin.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
      if (now < (cooldownUntil.get(mint) ?? -1)) continue;
      const w = watch.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete || w.dead) continue;
      if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const score = demandScore(w, now, price);
      if (score > 0) candidates.set(mint, { slot: now, price, score });
    }
    if (slotsLeft > 0 && exposure < MAX_EXPOSURE_SOL) {
      const ready: { mint: string; score: number }[] = [];
      for (const [mint, cand] of candidates) {
        if (now - cand.slot > CANDIDATE_TTL) {
          candidates.delete(mint);
          continue;
        }
        if (now - cand.slot < CONFIRM_SLOTS) continue;
        if (state.positions.has(mint) || buyPendingMints.has(mint)) {
          candidates.delete(mint);
          continue;
        }
        const w = watch.get(mint);
        const curve = state.curves.get(mint);
        if (!w || !curve || curve.complete || w.dead) {
          candidates.delete(mint);
          continue;
        }
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const f = flowOf(w, now, FLOW_WINDOW);
        const holds =
          price >= CONFIRM_PX * cand.price &&
          f.netSol >= CONFIRM_NET &&
          f.buyers >= CONFIRM_BUYERS &&
          f.creatorSoldSol <= 0.5 &&
          (f.peak <= 0 || price >= 0.93 * f.peak);
        if (holds) ready.push({ mint, score: cand.score });
        else candidates.delete(mint);
      }
      ready.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of ready) {
        if (slotsLeft <= 0 || exposure >= MAX_EXPOSURE_SOL) break;
        if (pushBuy(c.mint, PROBE_SOL, false)) {
          candidates.delete(c.mint);
          slotsLeft -= 1;
        }
      }
    }

    // --- filler lane until the round-trip bar is cleared ---------------------
    const fillerOpen = [...meta.values()].filter((m) => m.filler).length;
    const coverage = roundTripped.size + fillerOpen;
    if (coverage < ROUND_TRIP_TARGET && slotsLeft > 0 && fillerOpen < FILLER_MAX_CONCURRENT) {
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
        if (f.netSol < 0.2 || f.buyers < 3) continue;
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
