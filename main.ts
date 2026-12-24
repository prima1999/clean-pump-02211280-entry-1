// Clean Organic Trail: a conservative Pump.fun paper-trading bot.
// Entry only on early, broadly-held organic momentum: several distinct buyers,
// almost no sellers, buy volume dominating sell volume, no creator dump, no
// single-buyer concentration, price already up moderately but not chasing a
// blow-off top. Stake is small and bounded by the harness size cap; a winner
// whose curve reserve keeps growing may be topped up twice within a hard cost
// cap. Exits take profit at a fixed multiple or trail from the peak, while
// losers are cut by a hard stop, a soft time stop, and a stale-curve exit.
// A pace fallback loosens the filters late in the window only if the bot is
// behind the pace needed for the 20-coin round-trip guardrail.
// Deterministic: no network, no randomness, no external data.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MAX_AGE_SLOTS = 40;
const MIN_REAL_SOL = 2.5;
const MIN_BUYERS = 6;
const MAX_SELLERS = 2;
const MIN_BUY_SELL_RATIO = 2.5;
const RISE_LO = 1.2;
const RISE_HI = 2.2;
const PEAK_FRACTION = 0.92;
const FIRST_BUY_LO_SOL = 0.12;
const FIRST_BUY_HI_SOL = 2.0;
const MAX_CONCENTRATION = 0.45;
const STAKE_CAP_LAMPORTS = (LAMPORTS_PER_SOL * 6n) / 100n;
const MIN_STAKE_LAMPORTS = LAMPORTS_PER_SOL / 50n;
const TOPUP_CAP_LAMPORTS = LAMPORTS_PER_SOL / 50n;
const MAX_TOPUPS = 2;
const MAX_COST_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 100n;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10000;
const TAKE_PROFIT = 1.38;
const TRAIL_ARM = 1.18;
const TRAIL_FRACTION = 0.87;
const STOP_FRACTION = 0.82;
const SOFT_HOLD_SLOTS = 400;
const SOFT_MIN_REL = 1.05;
const HARD_HOLD_SLOTS = 900;
const STALE_SLOTS = 600;

interface Stats {
  createdSlot: number;
  creator: string;
  initPrice: number;
  buyers: Map<string, number>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  firstBuySol: number | null;
  creatorSold: boolean;
  peakRise: number;
  lastTradeSlot: number;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  tokens: bigint;
  costLamports: bigint;
  topups: number;
  entryRealSol: number;
}

const stats = new Map<string, Stats>();
const held = new Map<string, Held>();
const bought = new Set<string>();
const roundTripped = new Set<string>();
let startSlot: number | null = null;

function priceOf(vSol: bigint, vTok: bigint): number {
  if (vTok === 0n) return 0;
  return Number(vSol) / Number(vTok);
}

await runBot({
  onBatch(state, batch) {
    if (startSlot === null) startSlot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const prev = held.get(f.mint);
        const tokens = (prev?.tokens ?? 0n) + BigInt(f.token_amount);
        const cost = (prev?.costLamports ?? 0n) + BigInt(f.quote_lamports);
        const px = tokens > 0n ? Number(cost) / Number(tokens) : 0;
        const curveNow = state.curves.get(f.mint);
        held.set(f.mint, {
          entryPrice: px,
          peakPrice: Math.max(prev?.peakPrice ?? 0, px),
          entrySlot: prev?.entrySlot ?? batch.slot,
          tokens,
          costLamports: cost,
          topups: prev === undefined ? 0 : prev.topups + 1,
          entryRealSol: curveNow === undefined ? (prev?.entryRealSol ?? 0) : Number(curveNow.real_quote_reserves) / 1e9,
        });
      } else if (f.side === 'buy') {
        bought.delete(f.mint);
      } else if (f.side === 'sell' && f.status === 'filled') {
        roundTripped.add(f.mint);
        held.delete(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          initPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyers: new Map(),
          sellers: new Set(),
          buySol: 0,
          sellSol: 0,
          firstBuySol: null,
          creatorSold: false,
          peakRise: 1,
          lastTradeSlot: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        const s = stats.get(e.mint);
        if (s === undefined) continue;
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        s.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (s.firstBuySol === null) s.firstBuySol = sol;
          s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + sol);
          s.buySol += sol;
        } else {
          s.sellers.add(e.user);
          s.sellSol += sol;
          if (e.user === s.creator) s.creatorSold = true;
        }
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (s.initPrice > 0) s.peakRise = Math.max(s.peakRise, px / s.initPrice);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (curve === undefined || meta === undefined || curve.complete) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px <= 0 || meta.entryPrice <= 0) continue;
      meta.peakPrice = Math.max(meta.peakPrice, px);
      const rel = px / meta.entryPrice;
      const age = batch.slot - meta.entrySlot;
      const s = stats.get(mint);
      const stale = s !== undefined && batch.slot - s.lastTradeSlot >= STALE_SLOTS;
      const trailing = meta.peakPrice >= meta.entryPrice * TRAIL_ARM && px <= meta.peakPrice * TRAIL_FRACTION;
      const stopped = rel <= STOP_FRACTION;
      const softOut = age >= SOFT_HOLD_SLOTS && rel < SOFT_MIN_REL;
      const hardOut = age >= HARD_HOLD_SLOTS;
      const tookProfit = rel >= TAKE_PROFIT;
      if (tookProfit || trailing || stopped || softOut || hardOut || stale) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        free -= tx;
      } else if (
        !pendingBuy.has(mint) &&
        meta.topups < MAX_TOPUPS &&
        rel >= 1.15 &&
        Number(curve.real_quote_reserves) / 1e9 >= 1.6 * meta.entryRealSol &&
        meta.costLamports < MAX_COST_LAMPORTS
      ) {
        const cap = state.maxBuyLamports(mint);
        let amount = cap < TOPUP_CAP_LAMPORTS ? cap : TOPUP_CAP_LAMPORTS;
        const room = MAX_COST_LAMPORTS - meta.costLamports;
        if (amount > room) amount = room;
        if (amount >= MIN_STAKE_LAMPORTS && free >= amount + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          free -= amount + tx;
        }
      }
    }

    const elapsed = batch.slot - (startSlot ?? batch.slot);
    const committed = roundTripped.size + state.committedPositionCount();
    let loose = 0;
    if (elapsed > 30000 && committed < 10) loose = 1;
    if (elapsed > 60000 && committed < 17) loose = 2;
    if (elapsed > 85000 && committed < 23) loose = 3;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'TradeEvent' || !e.is_buy || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const mint = e.mint;
      if (bought.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (s === undefined || curve === undefined || curve.complete || s.initPrice <= 0) continue;
      const age = batch.slot - s.createdSlot;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rise = px / s.initPrice;
      const ratio = s.sellSol > 0 ? s.buySol / s.sellSol : 99;
      let largest = 0;
      for (const v of s.buyers.values()) largest = Math.max(largest, v);
      const concentration = s.buySol > 0 ? largest / s.buySol : 1;
      const organic =
        age <= MAX_AGE_SLOTS + 30 * loose &&
        realSol >= Math.max(1.0, MIN_REAL_SOL - 0.7 * loose) &&
        s.buyers.size >= Math.max(4, MIN_BUYERS - 2 * loose) &&
        s.sellers.size <= MAX_SELLERS + loose &&
        ratio >= Math.max(1.5, MIN_BUY_SELL_RATIO - 0.6 * loose) &&
        rise >= RISE_LO - 0.07 * loose &&
        rise <= RISE_HI + 0.3 * loose &&
        rise >= PEAK_FRACTION * s.peakRise &&
        s.firstBuySol !== null &&
        s.firstBuySol >= FIRST_BUY_LO_SOL &&
        s.firstBuySol <= FIRST_BUY_HI_SOL &&
        !s.creatorSold &&
        concentration <= MAX_CONCENTRATION + 0.05 * loose;
      if (!organic) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE_CAP_LAMPORTS ? cap : STAKE_CAP_LAMPORTS;
      if (amount < MIN_STAKE_LAMPORTS || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      bought.add(mint);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
