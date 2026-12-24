// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, NDJSON on stdin/stdout).
//
// What the dev window taught, in order:
//  1. Buying confirmed momentum on an established coin loses: by the time
//     90s of buy flow is visible the move is over and price mean-reverts,
//     and the 2-slot fill latency means you always buy after the jump.
//  2. The only positive-mean entries are very young coins (first minutes,
//     real reserve 1-8 SOL) whose flow looks organic: several distinct
//     buyers, almost no sellers, and no single wallet dominating the buys
//     (a one-wallet pump is a bundle/dev setup that dumps on you).
//  3. Rejected orders are free, so buys use a near-zero slippage tolerance:
//     an order only fills if price did not rise during the latency window,
//     otherwise it retries a few slots later. You never chase a vertical
//     candle; you fill on the pause.
//  4. Sizing stays a small probe at the 1%-of-reserve per-batch cap.
//     Building positions with add-on tranches across batches was tested
//     extensively and rejected: averaging up into a young coin's climax
//     amplified the worst windows far more than the best ones.
//  5. Exits are patient by memecoin standards (median path is -18%, the
//     mean lives in a fat right tail): disaster stop only, trailing stop
//     once well in profit, and a time stop because momentum decays in
//     minutes.
// If the distinct-mint pace lags the 20-mint guardrail, entry filters
// loosen in stages so the minimum is met without forcing bad early trades.
// Fully deterministic: no randomness, no wall clock, ties break by mint id.

const LAMPORTS = 1_000_000_000;

// ---- entry: young coin, organic flow (slots; ~0.21s per slot) ----
const FLOW_WINDOW = 280; // ~60s of trade flow
const FRESH_WINDOW = 70; // ~15s: flow must still be alive at entry
const MIN_RESERVE_SOL = 1;
const MAX_RESERVE_SOL = 8;
const MIN_BUY_FLOW_SOL = 0.8;
const MAX_SELL_FRAC = 0.15; // sells as a fraction of buys: almost no sellers
const MIN_UNIQUE_BUYERS = 4;
const MIN_TRADES = 6;
const MAX_LARGEST_BUY_FRAC = 0.3; // no single wallet may dominate the pump
const MAX_PRICE_RISE = 3; // over the flow window; young coins move fast
const MAX_PULLBACK_FROM_PEAK = 0.25;
const MAX_COIN_AGE_SLOTS = 2000; // ~7 minutes when the create is known
const SIZE_FRAC_OF_RESERVE = 0.0098; // just under the 100bps per-batch cap
const MAX_SIZE_SOL = 0.35;
const MIN_SIZE_SOL = 0.0098;
const MAX_ENTRIES_PER_MINT = 2;
const REENTRY_COOLDOWN = 700;
const BUY_SLIPPAGE_BPS = 10; // fill on the pause or not at all; retry is free

// ---- position building (adds across batches) ----
const ADD_TARGET_COST_SOL = 0.75; // build winners up to this total cost
const ADD_MIN_RET = 0.12; // add only while the trade is working...
const BUILD_WINDOW_SLOTS = 120; // ...or during the first ~25s build phase
const BUILD_MIN_RET = -0.05;
const ADD_INTERVAL_SLOTS = 12;
const ADD_MAX_AGE_SLOTS = 1000;
const MAX_ADDS = 0; // adds tested and rejected (see header, point 4)

// ---- exits ----
const STOP_RET = -0.35; // disaster stop; tight stops just lock in the median
const TRAIL_ARM_RET = 0.35;
const TRAIL_GIVEBACK = 0.22;
const TRAIL_PRICE_DROP = 0.22;
const TAKE_PROFIT_RET = 3;
const TIME_STOP_SLOTS = 560; // ~2 minutes if it is not working
const TIME_STOP_MAX_RET = 0.1;
const HARD_TIME_STOP_SLOTS = 1400; // ~5 minutes regardless, unless trailing

// ---- guardrail pace: loosen filters if distinct-mint progress lags ----
// Stages trigger on elapsed slots (the final window is 6h ~ 100k slots)
// only while progress is behind the pace needed for 20 mints.
const RELAX_STAGES = [
  { afterSlots: 20_000, progressBelow: 8 },
  { afterSlots: 40_000, progressBelow: 14 },
  { afterSlots: 60_000, progressBelow: 19 },
];

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface HistRec {
  slot: number;
  price: number;
}
interface MintState {
  createSlot: number; // -1 when the coin predates our first batch
  creator: string;
  vq: number; // virtual quote reserves, lamports
  vt: number; // virtual token reserves, raw units
  rq: number; // real quote reserves, lamports
  price: number; // lamports per raw token unit (vq / vt)
  trades: TradeRec[];
  hist: HistRec[];
  complete: boolean;
}
interface HeldMeta {
  entrySlot: number;
  peakPrice: number;
  peakRet: number;
  peakReserve: number;
  sellAttempts: number;
  lastAddSlot: number;
  adds: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldMeta>();
const pendingBuy = new Map<string, number>(); // mint -> decided slot
const pendingSell = new Map<string, number>();
const entriesPerMint = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const soldMints = new Set<string>();
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let orderCounter = 0;

function mintState(mint: string): MintState {
  let m = mints.get(mint);
  if (m === undefined) {
    m = {
      createSlot: -1,
      creator: '',
      vq: 0,
      vt: 0,
      rq: 0,
      price: 0,
      trades: [],
      hist: [],
      complete: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function num(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

function noteReserves(m: MintState, vq: number, vt: number, rq: number, slot: number): void {
  if (vq > 0) m.vq = vq;
  if (vt > 0) m.vt = vt;
  if (rq >= 0 && vq > 0) m.rq = rq;
  if (m.vq > 0 && m.vt > 0) {
    m.price = m.vq / m.vt;
    const last = m.hist[m.hist.length - 1];
    if (last === undefined || slot > last.slot + 4 || Math.abs(m.price / last.price - 1) > 0.02) {
      m.hist.push({ slot, price: m.price });
    }
  }
  while (m.hist.length > 0 && m.hist[0]!.slot < slot - 4000) m.hist.shift();
  while (m.trades.length > 0 && m.trades[0]!.slot < slot - 4000) m.trades.shift();
}

interface Flow {
  buySol: number;
  sellSol: number;
  trades: number;
  uniqueBuyers: number;
  largestBuy: number;
  creatorSellSol: number;
}

function flowSince(m: MintState, fromSlot: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let largestBuy = 0;
  let creatorSellSol = 0;
  const buyers = new Set<string>();
  for (let i = m.trades.length - 1; i >= 0; i--) {
    const t = m.trades[i]!;
    if (t.slot < fromSlot) break;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      if (t.sol > largestBuy) largestBuy = t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (m.creator !== '' && t.user === m.creator) creatorSellSol += t.sol;
    }
  }
  return { buySol, sellSol, trades, uniqueBuyers: buyers.size, largestBuy, creatorSellSol };
}

function priceAtOrBefore(m: MintState, slot: number): number {
  let best = 0;
  for (let i = m.hist.length - 1; i >= 0; i--) {
    if (m.hist[i]!.slot <= slot) {
      best = m.hist[i]!.price;
      break;
    }
  }
  if (best === 0 && m.hist.length > 0) best = m.hist[0]!.price;
  return best;
}

function peakPriceSince(m: MintState, fromSlot: number): number {
  let peak = m.price;
  for (let i = m.hist.length - 1; i >= 0; i--) {
    if (m.hist[i]!.slot < fromSlot) break;
    if (m.hist[i]!.price > peak) peak = m.hist[i]!.price;
  }
  return peak;
}

// Estimated SOL proceeds of selling `tokens` raw units into the curve now,
// after the ~1.25% protocol+creator fee on the sell side.
function estProceedsSol(m: MintState, tokens: number): number {
  if (m.vq <= 0 || m.vt <= 0 || tokens <= 0) return 0;
  const raw = (tokens * m.vq) / (m.vt + tokens);
  const capped = Math.min(raw, m.rq);
  return (capped * 0.9875) / LAMPORTS;
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter++;
  return `o${orderCounter}`;
}

function onBatch(batch: any): Order[] {
  const slot = num(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const e of Array.isArray(batch.events) ? batch.events : []) {
    if (e === null || typeof e !== 'object' || typeof e.mint !== 'string') continue;
    const m = mintState(e.mint);
    if (e.event === 'CreateEvent') {
      m.createSlot = slot;
      m.creator = typeof e.creator === 'string' ? e.creator : '';
      noteReserves(m, num(e.virtual_quote_reserves), num(e.virtual_token_reserves), 0, slot);
    } else if (e.event === 'TradeEvent') {
      if (m.creator === '' && typeof e.creator === 'string') m.creator = e.creator;
      noteReserves(
        m,
        num(e.virtual_quote_reserves),
        num(e.virtual_token_reserves),
        num(e.real_quote_reserves),
        slot,
      );
      m.trades.push({
        slot,
        buy: e.is_buy === true,
        sol: num(e.sol_amount) / LAMPORTS,
        user: typeof e.user === 'string' ? e.user : '',
      });
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      m.complete = true;
    }
  }
  for (const mark of Array.isArray(batch.marks) ? batch.marks : []) {
    if (mark === null || typeof mark !== 'object' || typeof mark.mint !== 'string') continue;
    const m = mintState(mark.mint);
    noteReserves(
      m,
      num(mark.virtual_quote_reserves),
      num(mark.virtual_token_reserves),
      num(mark.real_quote_reserves),
      slot,
    );
  }

  for (const f of Array.isArray(batch.fills) ? batch.fills : []) {
    if (f === null || typeof f !== 'object' || typeof f.mint !== 'string') continue;
    if (typeof f.client_id === 'string' && f.client_id.startsWith('_')) {
      held.delete(f.mint);
      pendingBuy.delete(f.mint);
      pendingSell.delete(f.mint);
      soldMints.add(f.mint);
      lastExitSlot.set(f.mint, slot);
      continue;
    }
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        const m = mintState(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: num(f.slot) || slot,
            peakPrice: m.price,
            peakRet: 0,
            peakReserve: m.rq,
            sellAttempts: 0,
            lastAddSlot: slot,
            adds: 0,
          });
          entriesPerMint.set(f.mint, (entriesPerMint.get(f.mint) ?? 0) + 1);
        }
      } else if (f.reason === 'max_slippage') {
        // The free-option retry: price ran during latency, try again on
        // the next pause instead of sitting out the whole move.
        cooldownUntil.set(f.mint, slot + 3);
      } else {
        cooldownUntil.set(f.mint, slot + (f.status === 'failed' ? 30 : 90));
      }
    } else if (f.side === 'sell') {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') {
        held.delete(f.mint);
        soldMints.add(f.mint);
        lastExitSlot.set(f.mint, slot);
      } else {
        const meta = held.get(f.mint);
        if (meta !== undefined) meta.sellAttempts++;
      }
    }
  }
  for (const [mint, decided] of pendingBuy) if (slot - decided > 30) pendingBuy.delete(mint);
  for (const [mint, decided] of pendingSell) if (slot - decided > 30) pendingSell.delete(mint);

  const account = batch.account ?? {};
  const cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions: any[] = Array.isArray(account.positions) ? account.positions : [];
  const posByMint = new Map<string, { tokens: number; costSol: number }>();
  for (const p of positions) {
    if (p !== null && typeof p === 'object' && typeof p.mint === 'string' && num(p.token_amount) > 0) {
      posByMint.set(p.mint, {
        tokens: num(p.token_amount),
        costSol: num(p.cost_lamports) / LAMPORTS,
      });
      if (!held.has(p.mint)) {
        const m = mintState(p.mint);
        held.set(p.mint, {
          entrySlot: slot,
          peakPrice: m.price,
          peakRet: 0,
          peakReserve: m.rq,
          sellAttempts: 0,
          lastAddSlot: slot,
          adds: 0,
        });
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!posByMint.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
  }

  const orders: Order[] = [];
  const retByMint = new Map<string, number>();

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const mint of [...posByMint.keys()].sort()) {
    if (orders.length >= maxOrdersPerBatch) break;
    const pos = posByMint.get(mint)!;
    const meta = held.get(mint)!;
    const m = mintState(mint);
    if (m.price > meta.peakPrice) meta.peakPrice = m.price;
    if (m.rq > meta.peakReserve) meta.peakReserve = m.rq;
    const ret = pos.costSol > 0 ? estProceedsSol(m, pos.tokens) / pos.costSol - 1 : 0;
    retByMint.set(mint, ret);
    if (ret > meta.peakRet) meta.peakRet = ret;
    if (pendingSell.has(mint)) continue;
    const age = slot - meta.entrySlot;
    let sell = false;
    let urgent = false;
    if (m.complete || ret <= STOP_RET) {
      sell = true;
      urgent = true;
    } else if (ret >= TAKE_PROFIT_RET) {
      sell = true;
    } else if (
      meta.peakRet >= TRAIL_ARM_RET &&
      (ret <= meta.peakRet - TRAIL_GIVEBACK ||
        (meta.peakPrice > 0 && m.price <= meta.peakPrice * (1 - TRAIL_PRICE_DROP)))
    ) {
      sell = true;
    } else if (age >= HARD_TIME_STOP_SLOTS && meta.peakRet < TRAIL_ARM_RET) {
      sell = true;
    } else if (age >= TIME_STOP_SLOTS && ret < TIME_STOP_MAX_RET) {
      sell = true;
    } else if (meta.peakReserve > 0 && m.rq < meta.peakReserve * 0.55 && ret < 0) {
      sell = true;
      urgent = true;
    } else if (age >= FLOW_WINDOW && ret < 0.05) {
      const f = flowSince(m, slot - FLOW_WINDOW);
      if (f.sellSol > f.buySol * 1.2 && f.sellSol > 0.5) {
        sell = true;
        urgent = true;
      }
    }
    if (!sell) continue;
    const frac = meta.sellAttempts === 0 ? 1 : meta.sellAttempts === 1 ? 0.5 : 0.25;
    const tokens = Math.max(1, Math.floor(pos.tokens * frac));
    orders.push({
      side: 'sell',
      client_id: nextId(),
      mint,
      token_amount: String(tokens),
      max_slippage_bps: urgent || meta.sellAttempts > 0 ? 3000 : 1500,
    });
    pendingSell.set(mint, slot);
  }

  // ---- adds: build size only into trades that are working ----
  for (const mint of [...posByMint.keys()].sort()) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;
    const pos = posByMint.get(mint)!;
    const meta = held.get(mint)!;
    const m = mintState(mint);
    const age = slot - meta.entrySlot;
    const ret = retByMint.get(mint) ?? 0;
    if (m.complete || age > ADD_MAX_AGE_SLOTS || meta.adds >= MAX_ADDS) continue;
    if (slot - meta.lastAddSlot < ADD_INTERVAL_SLOTS) continue;
    if (pos.costSol >= ADD_TARGET_COST_SOL) continue;
    const building = age <= BUILD_WINDOW_SLOTS && ret >= BUILD_MIN_RET;
    if (!building && ret < ADD_MIN_RET) continue;
    const flow = flowSince(m, slot - FLOW_WINDOW);
    if (flow.buySol < 0.5 || flow.sellSol > 0.35 * flow.buySol) continue;
    if (flow.creatorSellSol > 0) continue;
    const reserveSol = m.rq / LAMPORTS;
    const tranche = Math.min(
      SIZE_FRAC_OF_RESERVE * reserveSol,
      ADD_TARGET_COST_SOL - pos.costSol,
      cashSol * 0.12,
    );
    if (tranche < MIN_SIZE_SOL) continue;
    orders.push({
      side: 'buy',
      client_id: nextId(),
      mint,
      quote_lamports: String(Math.floor(tranche * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuy.set(mint, slot);
    meta.lastAddSlot = slot;
    meta.adds++;
  }

  // ---- entries ----
  let pendingNew = 0;
  for (const mint of pendingBuy.keys()) if (!posByMint.has(mint)) pendingNew++;
  const openSlots = maxPositions - posByMint.size - pendingNew;
  if (openSlots > 0 && cashSol > 0.2 && orders.length < maxOrdersPerBatch) {
    const elapsed = slot - firstSlot;
    const progress = soldMints.size + posByMint.size;
    let stage = 0;
    for (const s of RELAX_STAGES) {
      if (elapsed > s.afterSlots && progress < s.progressBelow) stage++;
    }
    const minReserve = [MIN_RESERVE_SOL, 1, 0.8, 0.7][stage]!;
    const maxReserve = [MAX_RESERVE_SOL, 10, 12, 16][stage]!;
    const minBuyFlow = [MIN_BUY_FLOW_SOL, 0.7, 0.55, 0.45][stage]!;
    const minBuyers = [MIN_UNIQUE_BUYERS, 4, 3, 3][stage]!;
    const minTrades = [MIN_TRADES, 6, 5, 4][stage]!;
    const maxSellFrac = [MAX_SELL_FRAC, 0.22, 0.32, 0.42][stage]!;
    const maxLargest = [MAX_LARGEST_BUY_FRAC, 0.38, 0.48, 0.58][stage]!;
    const maxAge = [MAX_COIN_AGE_SLOTS, 3500, 6000, 12000][stage]!;

    interface Cand {
      mint: string;
      score: number;
      sizeSol: number;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (posByMint.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const lastExit = lastExitSlot.get(mint);
      if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN) continue;
      const m = mintState(mint);
      if (m.complete || m.price <= 0) continue;
      if (m.createSlot >= 0 && slot - m.createSlot > maxAge) continue;
      const reserveSol = m.rq / LAMPORTS;
      if (reserveSol < minReserve || reserveSol > maxReserve) continue;

      const flow = flowSince(m, slot - FLOW_WINDOW);
      if (flow.trades < minTrades) continue;
      if (flow.uniqueBuyers < minBuyers) continue;
      if (flow.buySol < minBuyFlow) continue;
      if (flow.sellSol > maxSellFrac * flow.buySol) continue;
      if (flow.largestBuy > maxLargest * flow.buySol) continue;
      if (flow.creatorSellSol > 0) continue;

      const fresh = flowSince(m, slot - FRESH_WINDOW);
      if (fresh.buySol <= fresh.sellSol || fresh.trades < 2) continue;

      const past = priceAtOrBefore(m, slot - FLOW_WINDOW);
      if (past > 0 && m.price / past - 1 > MAX_PRICE_RISE) continue;
      const peak = peakPriceSince(m, slot - FLOW_WINDOW);
      if (peak > 0 && m.price < peak * (1 - MAX_PULLBACK_FROM_PEAK)) continue;

      // Relax-stage trades exist to meet the mint guardrail, so they are
      // sized smaller than full-conviction stage-0 entries.
      const sizeSol = Math.max(
        0.011,
        Math.min(MAX_SIZE_SOL, SIZE_FRAC_OF_RESERVE * reserveSol, cashSol * 0.15) *
          [1, 0.7, 0.55, 0.45][stage]!,
      );
      if (sizeSol < MIN_SIZE_SOL) continue;
      const score =
        (flow.buySol / Math.max(reserveSol, 1)) * Math.min(flow.uniqueBuyers, 20) +
        Math.min(flow.uniqueBuyers, 20) * 0.05;
      cands.push({ mint, score, sizeSol });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    let budget = cashSol * 0.9;
    let placed = 0;
    for (const c of cands) {
      if (placed >= openSlots || orders.length >= maxOrdersPerBatch) break;
      if (c.sizeSol > budget) continue;
      budget -= c.sizeSol;
      orders.push({
        side: 'buy',
        client_id: nextId(),
        mint: c.mint,
        quote_lamports: String(Math.floor(c.sizeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuy.set(c.mint, slot);
      placed++;
    }
  }

  return orders.slice(0, maxOrdersPerBatch);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // malformed line: nothing sensible to reply to
  }
  if (msg === null || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    const caps = msg.caps ?? {};
    if (num(caps.max_open_positions) > 0) maxPositions = Math.floor(num(caps.max_open_positions));
    if (num(caps.max_orders_per_batch) > 0) {
      maxOrdersPerBatch = Math.floor(num(caps.max_orders_per_batch));
    }
    return;
  }
  if (msg.type === 'done') {
    process.stdout.write('', () => process.exit(0));
    return;
  }
  if (msg.type !== 'batch') return;
  let orders: Order[] = [];
  try {
    orders = onBatch(msg);
  } catch {
    orders = []; // never crash on a strange batch; holding is always legal
  }
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim() !== '') handleLine(buffer);
});
