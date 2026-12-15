// Quiet Flow: a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea: on pump.fun bonding curves the loudest inflow is usually exit
// liquidity for earlier wallets. This bot instead buys liquid curves
// (20-50 SOL of real reserve) showing moderate, broad-based net inflow over
// a 30-slot window -- a few distinct buyers, no single wallet dominating,
// sellers not overwhelming buyers, the creator not dumping, and price
// orderly near its window high -- then exits mechanically within 300 slots.
//
// Revision after the first dev grade (-3.32 SOL, 79 round trips): the
// original 800-slot window, 6000-slot hold and 0.9 SOL ladder were all far
// too slow and too big for this tape -- forward returns decay within a few
// hundred slots and laddering into strength mostly averaged into dumps.
//
// Revision after the second dev grade (-2.34 SOL, 539 round trips) and an
// offline study of the dev tape with latency, curve impact and fees: almost
// every signature is negative-expectancy per trade once the ~2.5% round-trip
// curve fees are paid, and trade count is the biggest controllable loss.
// The least-bad segment in both halves of the dev window was liquid curves
// (20-50 SOL real reserve) with moderate, broad-based inflow -- not the
// hottest flow, which is mostly exit liquidity. So the bot now trades only
// that segment, at most once per coin and at most 30 times in the window,
// with a tight 3% buy-slippage cap so latency price jumps reject the fill
// instead of chasing it, and it stops taking main entries entirely if
// equity falls 0.35 SOL below start. The 20-coin guardrail is met by the
// main trades plus minimum-size pacing probes on the most liquid curve.
//
// Exits are mechanical: a hard stop against cost, a trailing stop once the
// position has been meaningfully in profit, a flow-fade exit when recent
// net flow turns strongly negative without profit to protect, and a maximum
// hold so capital recycles inside the 6-hour final window. A pacing probe
// guarantees the guardrail of round trips on at least 20 distinct coins:
// if completed round trips lag the pace the window length implies, the bot
// buys a tiny amount of the most liquid curve it is not holding and sells
// it as soon as the fill lands.
//
// Everything is a pure function of the batch stream: no clock, no network,
// no randomness. Paper money only; the harness owns fills and fees.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- entry signature (window in slots; the tape moves in tens of slots) ---
const WINDOW = 30; // lookback for both sleeves' flow signature

// Main sleeve: liquid curves with moderate, broad-based inflow. Both
// sleeves share the same exit shape; A is kept as the label for it.
const A_MIN_REAL_SOL = 20;
const A_MAX_REAL_SOL = 50;
const A_MIN_NET_SOL = 0;
const A_MAX_NET_SOL = 3;
const A_MIN_BUYERS = 3;
const A_MAX_BUYERS = 6;
const A_MIN_PRICE_UP = -0.1;
const A_MAX_PRICE_UP = 0.4;
const A_NEAR_HIGH = 0.9;
// 0.15 SOL: doubling the stake graded worse per unit on dev (curve impact
// on 20-50 SOL reserves eats the extra size), so size stays here.
const A_STAKE_SOL = 0.15;
const A_STOP = 0.18;
const A_TAKE_PROFIT = 1.35;
const A_TRAIL_ARM = 0.2;
const A_TRAIL_GIVEBACK = 0.12;
const MAX_MAIN_ENTRIES = 30; // trade count is the biggest controllable loss
const EQUITY_FLOOR_SOL = 9.65; // stop main entries after a 0.35 SOL drawdown

const MAX_BUYER_SHARE = 0.6; // one wallet dominating flow is a bundle, not demand
const MAX_SELL_RATIO = 0.5; // sell SOL / buy SOL inside the window
const MIN_BUY_SOL = 0.01; // guardrail round-trip floor; below this fees dominate
const BUY_SLIPPAGE_BPS = 300; // reject fills the latency already ran away from
const MAX_HOLD_SLOTS = 300;
const FADE_WINDOW = 30;
const FADE_NET_SOL = -1.0; // strong net outflow with no profit: leave
const COOLDOWN_SLOTS = 1000;
const MAX_ENTRIES_PER_COIN = 1;

// --- guardrail pacing (round trips on >= 20 coins, each buy >= 0.01 SOL) ---
const PROBE_SOL = 0.011;
const PROBE_START_SLOT = 10000; // elapsed slots before pacing probes can fire
const PROBE_PACE_SLOTS = 2500; // one finished round trip per this many slots

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  createdSlot: number | null;
  creator: string | null;
  tape: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  creatorSoldAt: number;
}

interface HeldInfo {
  firstSeenSlot: number;
  peakValueSol: number;
  lastAddSlot: number;
  probe: boolean;
  kind: 'A' | 'B' | 'P';
}

const watch = new Map<Pubkey, CoinWatch>();
const held = new Map<Pubkey, HeldInfo>();
const roundTripped = new Set<Pubkey>();
const probePending = new Set<Pubkey>();
const decidedKind = new Map<Pubkey, 'A' | 'B' | 'P'>();
let mainEntries = 0;
let firstSlot: number | null = null;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL received for selling `tokens` into the curve, after curve fees. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tok = Number(tokens);
  if (vt + tok <= 0) return 0;
  const gross = (vq * tok) / (vt + tok);
  return (gross * 0.9875) / SOL; // ~95+30 bps curve fees
}

function watchOf(mint: Pubkey): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = { createdSlot: null, creator: null, tape: [], entries: 0, cooldownUntil: 0, creatorSoldAt: -1 };
    watch.set(mint, w);
  }
  return w;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  buyerSol: Map<string, number>;
  startPrice: number;
  highPrice: number;
}

function windowStats(w: CoinWatch, nowSlot: number, window: number): WindowStats {
  const s: WindowStats = {
    netSol: 0, buySol: 0, sellSol: 0, buys: 0,
    buyers: new Set(), buyerSol: new Map(), startPrice: 0, highPrice: 0,
  };
  for (const t of w.tape) {
    if (t.slot < nowSlot - window) continue;
    if (s.startPrice === 0) s.startPrice = t.price;
    if (t.price > s.highPrice) s.highPrice = t.price;
    if (t.isBuy) {
      s.buySol += t.sol; s.netSol += t.sol; s.buys += 1;
      s.buyers.add(t.user);
      s.buyerSol.set(t.user, (s.buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      s.sellSol += t.sol; s.netSol -= t.sol;
    }
  }
  return s;
}

/** The main sleeve: liquid curve, moderate broad-based inflow, price orderly. */
function sleeveOf(state: BotState, mint: Pubkey, w: CoinWatch, nowSlot: number): 'A' | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || w.createdSlot === null) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < A_MIN_REAL_SOL || realSol > A_MAX_REAL_SOL) return null;
  if (w.creatorSoldAt >= nowSlot - WINDOW) return null; // creator dumping into the window
  const s = windowStats(w, nowSlot, WINDOW);
  if (s.netSol < A_MIN_NET_SOL || s.netSol > A_MAX_NET_SOL) return null;
  if (s.buyers.size < A_MIN_BUYERS || s.buyers.size > A_MAX_BUYERS) return null;
  if (s.buySol <= 0 || s.sellSol / s.buySol > MAX_SELL_RATIO) return null;
  let topBuyer = 0;
  for (const v of s.buyerSol.values()) if (v > topBuyer) topBuyer = v;
  if (topBuyer / s.buySol > MAX_BUYER_SHARE) return null;
  if (s.startPrice <= 0 || s.highPrice <= 0) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const up = price / s.startPrice - 1;
  if (up < A_MIN_PRICE_UP || up > A_MAX_PRICE_UP) return null;
  if (price < A_NEAR_HIGH * s.highPrice) return null;
  return 'A';
}

function pendingFor(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Ingest the tape.
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      const w = watchOf(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
        w.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        w.tape.push({ slot: e.slot, isBuy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, price });
        if (!e.is_buy && w.creator !== null && e.user === w.creator) w.creatorSoldAt = e.slot;
        if (w.tape.length > 400) w.tape.splice(0, w.tape.length - 400);
        touched.push(e.mint);
      }
    }
    // Prune stale tape heads lazily for touched coins.
    for (const mint of touched) {
      const w = watch.get(mint);
      if (!w) continue;
      let drop = 0;
      while (drop < w.tape.length && w.tape[drop].slot < now - WINDOW - FADE_WINDOW) drop += 1;
      if (drop > 0) w.tape.splice(0, drop);
    }

    // Track fills: a filled sell of a coin we bought completes a round trip.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // A rejected probe must not block pacing forever; it may retry.
        if (f.side === 'buy') probePending.delete(f.mint);
        continue;
      }
      if (f.side === 'sell' && !f.client_id.startsWith('_')) roundTripped.add(f.mint);
      if (f.side === 'sell') {
        const w = watch.get(f.mint);
        if (w) w.cooldownUntil = now + COOLDOWN_SLOTS;
        held.delete(f.mint);
        probePending.delete(f.mint);
      }
    }

    // Register newly held positions.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, { firstSeenSlot: now, peakValueSol: 0, lastAddSlot: now, probe: probePending.has(mint), kind: decidedKind.get(mint) ?? 'B' });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingFor(state, mint)) held.delete(mint);
    }

    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // --- exits first: freeing a slot matters more than a new entry ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingFor(state, mint)) continue;
      const info = held.get(mint);
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = liquidationSol(state, mint, pos.token_amount);
      if (info && valueSol > info.peakValueSol) info.peakValueSol = valueSol;
      const w = watch.get(mint);
      const stop = A_STOP;
      const takeProfit = A_TAKE_PROFIT;
      const trailArm = A_TRAIL_ARM;
      const trailGiveback = A_TRAIL_GIVEBACK;
      let exit = false;
      if (info?.probe) exit = true; // pacing probe: sell as soon as it lands
      else if (w && w.creatorSoldAt > (info?.firstSeenSlot ?? 0)) exit = true; // creator exits: follow
      else if (costSol > 0 && valueSol <= costSol * (1 - stop)) exit = true;
      else if (costSol > 0 && valueSol >= costSol * takeProfit) exit = true;
      else if (info && costSol > 0 && info.peakValueSol >= costSol * (1 + trailArm)
        && valueSol <= info.peakValueSol * (1 - trailGiveback)) exit = true;
      else if (info && now - info.firstSeenSlot >= MAX_HOLD_SLOTS) exit = true;
      else if (w && costSol > 0 && valueSol < costSol * 1.05
        && windowStats(w, now, FADE_WINDOW).netSol < FADE_NET_SOL) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
    }

    // --- new entries: capped count, equity floor, moderate flow first ---
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided above will free their slots once filled; do not count them yet.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) equitySol += liquidationSol(state, mint, pos.token_amount);
    const candidates: { mint: Pubkey; net: number; kind: 'A' }[] = [];
    const seen = new Set<Pubkey>();
    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if (state.positions.has(mint) || pendingFor(state, mint)) continue;
      const w = watch.get(mint);
      if (!w || w.entries >= MAX_ENTRIES_PER_COIN || now < w.cooldownUntil) continue;
      const kind = sleeveOf(state, mint, w, now);
      if (kind !== null) {
        candidates.push({ mint, net: windowStats(w, now, WINDOW).netSol, kind });
      }
    }
    // Moderate inflow first: the hottest flow in the window was exit liquidity.
    candidates.sort((a, b) => Math.abs(a.net - 1.5) - Math.abs(b.net - 1.5) || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= maxOrders || slots <= 0) break;
      if (mainEntries >= MAX_MAIN_ENTRIES || equitySol < EQUITY_FLOOR_SOL) break;
      const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(A_STAKE_SOL, capSol, freeSol - txSol);
      if (amount < MIN_BUY_SOL) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      decidedKind.set(c.mint, c.kind);
      mainEntries += 1;
      const w = watch.get(c.mint);
      if (w) w.entries += 1;
      freeSol -= amount + txSol;
      slots -= 1;
    }

    // --- guardrail pacing probe ---
    const elapsed = now - (firstSlot ?? now);
    const paceTarget = Math.min(20, Math.floor(elapsed / PROBE_PACE_SLOTS));
    if (elapsed >= PROBE_START_SLOT && roundTripped.size + state.committedPositionCount() < paceTarget
      && slots > 0 && orders.length < maxOrders && freeSol > PROBE_SOL + txSol) {
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingFor(state, mint)) continue;
        if (roundTripped.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol > bestReal && realSol >= 10) { bestReal = realSol; best = mint; }
      }
      if (best !== null) {
        const capSol = Number(state.maxBuyLamports(best)) / SOL;
        const amount = Math.min(PROBE_SOL, capSol);
        if (amount >= 0.01) {
          // Probes exist to satisfy the guardrail: wide slippage, tiny size.
          orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 2000 });
          probePending.add(best);
          decidedKind.set(best, 'P');
        }
      }
    }

    return orders;
  },
});
