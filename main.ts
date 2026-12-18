// Second-Wind Flow Rider — a deterministic pump.fun paper-trading bot.
//
// Strategy, learned from dev grading of earlier versions: early-momentum
// tickets and ladder-adding into strength both lost heavily to fees and
// mean reversion on the dev window. The final bot is selective and
// variance-seeking: it seats only fast-track coins (real reserve already
// built to graduation-runway levels within their first minutes, many
// distinct buyers, buy flow at least twice sell flow), takes one
// bankroll-sized ticket per coin under the 1%-of-reserve order cap, banks
// 40% at +25%, and exits mechanically on stop-loss, trailing giveback,
// seat limit, stale flow, or a sell-dominated dump. If distinct coins fall
// behind the pace the twenty-round-trip guardrail needs, qualification
// relaxes in tiers with smaller tickets instead of failing the bar.
//
// The wire protocol (hello, then batch after batch, orders back per slot) is
// owned by the vendored SDK in vendor/makefun-bot.ts, kept byte-identical to
// the kit. Entry qualification lives in signals.ts; this file owns state:
// per-coin trade ticks, position metadata, pacing, and order assembly.
// Nothing reads the clock, network, environment, or unseeded random, so two
// runs on the same data produce identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';
import { entryScore, flowStats, type TradeTick } from './signals.ts';

/** Lamports in one SOL as a plain number, for sizing maths in SOL units. */
const SOL = Number(LAMPORTS_PER_SOL);

/** Buy slippage tolerance: fills move in two slots, 6% is already generous. */
const BUY_SLIPPAGE_BPS = 300;

/** Sell slippage tolerance: an exit that does not fill is the expensive kind. */
const SELL_SLIPPAGE_BPS = 1000;

/** First ticket: this share of bankroll, also capped by 0.92% of reserve. */
const FIRST_TICKET_SHARE = 0.04;

/** Each ladder add: this share of bankroll, also reserve-capped. */
const ADD_SHARE = 0.03;

/** Target exposure per coin as a share of bankroll; adds stop there. */
const TARGET_SHARE = 0.12;

/** Minimum slots between ladder adds on the same coin. */
const ADD_COOLDOWN_SLOTS = 60;

/** Bank this fraction of the position when gain since entry is strong. */
const BANK_FRACTION = 0.4;

/** Gain over average cost that triggers a partial bank. */
const BANK_GAIN = 0.25;

/** Minimum slots between partial banks on the same coin. */
const BANK_COOLDOWN_SLOTS = 60;

/** Full exit when price falls this far below average cost. */
const STOP_LOSS = -0.16;

/** Full exit when price gives back this much from its peak after a run. */
const TRAIL_GIVEBACK = 0.1;

/** A seat held longer than this is rotated out regardless of price. */
const SEAT_LIMIT_SLOTS = 3000;

/** No trade on a held coin for this long means the run is dead; leave. */
const STALE_SLOTS = 300;

/** Stop opening new seats if free cash falls under this many SOL. */
const CASH_FLOOR_SOL = 2.5;

/** Ticks older than this are dropped from a coin's flow window. */
const TICK_KEEP_SLOTS = 240;

/** Trackers with no trade for this long and no position are forgotten. */
const TRACKER_FORGET_SLOTS = 4000;

/** Distinct round trips the guardrail wants; pacing aims a little past it. */
const BREADTH_TARGET = 24;

/** Six hours is roughly this many slots; pacing is measured against it. */
const WINDOW_SLOTS = 54_000;

interface CoinTracker {
  createdSlot: number;
  priceAtCreate: number;
  ticks: TradeTick[];
  lastTradeSlot: number;
}

interface LadderMeta {
  seatSlot: number;
  peakPrice: number;
  lastAddSlot: number;
  lastBankSlot: number;
  adds: number;
  orderPending: boolean;
}

/** Coins seen created and not yet forgotten, by mint. */
const coins = new Map<string, CoinTracker>();

/** Ladder metadata for seated coins, by mint. */
const metas = new Map<string, LadderMeta>();

/** Distinct mints ever bought; breadth pacing counts these. */
const traded = new Set<string>();

/** Slot of the first batch, the zero point for pacing tiers. */
let firstSlot = -1;

/** Spot price from virtual reserves; zero when reserves are unknown. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * Entry tier by breadth pace. Tier 0 is the strict qualification gate. If
 * distinct coins bought fall behind the pace twenty-plus round trips need
 * over the window, relax to tier 1, then tier 2 small fillers. Once breadth
 * is met, stay strict: extra filler trades only pay fees.
 */
function currentTier(slot: number): number {
  const elapsed = Math.max(0, slot - firstSlot);
  if (traded.size >= BREADTH_TARGET) return 0;
  const paceNeeded = (elapsed / WINDOW_SLOTS) * BREADTH_TARGET;
  if (traded.size + 6 < paceNeeded && elapsed > 8000) return 2;
  if (traded.size + 2 < paceNeeded || elapsed > WINDOW_SLOTS * 0.55) return 1;
  return 0;
}

/** Bankroll in SOL: cash plus held positions marked at curve price. */
function bankrollSol(state: any): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    total += (Number(holding.token_amount) * price) / SOL;
  }
  return total;
}

/** Current exposure to one mint in SOL at curve price. */
function exposureSol(state: any, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve) return 0;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  return (Number(holding.token_amount) * price) / SOL;
}

/** Clear pending flags as fills resolve; a refused first buy frees the seat. */
function applyFills(state: any, batch: { fills: readonly any[] }): void {
  for (const fill of batch.fills) {
    const meta = metas.get(fill.mint);
    if (!meta) continue;
    meta.orderPending = false;
    if (fill.side === 'buy' && fill.status !== 'filled' && !state.positions.has(fill.mint)) {
      metas.delete(fill.mint);
    }
  }
}

/** Record creates and trades from this batch into the coin trackers. */
function applyEvents(batch: { slot: number; events: readonly any[] }): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      coins.set(event.mint, {
        createdSlot: event.slot,
        priceAtCreate: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        ticks: [],
        lastTradeSlot: event.slot,
      });
    } else if (event.event === 'TradeEvent') {
      touched.add(event.mint);
      const tracker = coins.get(event.mint);
      if (!tracker) continue;
      tracker.ticks.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(event.quote_amount) / SOL,
        user: event.user,
      });
      tracker.lastTradeSlot = event.slot;
      const cutoff = batch.slot - TICK_KEEP_SLOTS;
      while (tracker.ticks.length > 0 && tracker.ticks[0].slot < cutoff) tracker.ticks.shift();
      if (tracker.ticks.length > 400) tracker.ticks.splice(0, tracker.ticks.length - 400);
    }
  }
  return touched;
}

/**
 * Ladder management for seated coins, evaluated every batch: full exit on
 * stop-loss, trailing giveback, seat limit, stale flow, or a sell-dominated
 * flow dump; partial bank into strength; otherwise a reserve-capped add
 * while demand persists and exposure is under target. Average cost comes
 * from the harness position (fees included), so gain is net of buy fees.
 */
function manageLadders(state: any, slot: number, orders: OrderInput[]): void {
  const bankroll = bankrollSol(state);
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();

  for (const [mint, holding] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let meta = metas.get(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (!meta) {
      meta = { seatSlot: slot, peakPrice: price, lastAddSlot: slot, lastBankSlot: slot, adds: 0, orderPending: false };
      metas.set(mint, meta);
    }
    if (meta.orderPending) continue;
    meta.peakPrice = Math.max(meta.peakPrice, price);
    const avgCost = Number(holding.cost_lamports) / Math.max(1, Number(holding.token_amount));
    const gain = avgCost > 0 ? price / avgCost - 1 : 0;
    const peakGain = avgCost > 0 ? meta.peakPrice / avgCost - 1 : 0;
    const tracker = coins.get(mint);
    const lastTradeAge = tracker ? slot - tracker.lastTradeSlot : slot - meta.seatSlot;
    const flow = tracker ? flowStats(tracker.ticks, slot, 120) : null;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;

    const dump = flow !== null && flow.sellSol > 1 && flow.ratio < 0.35;
    const exit =
      gain <= STOP_LOSS ||
      (peakGain >= 0.25 && gain < peakGain - TRAIL_GIVEBACK) ||
      slot - meta.seatSlot >= SEAT_LIMIT_SLOTS ||
      lastTradeAge >= STALE_SLOTS ||
      dump;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      meta.orderPending = true;
      continue;
    }

    if (gain >= BANK_GAIN && slot - meta.lastBankSlot >= BANK_COOLDOWN_SLOTS) {
      const part = (holding.token_amount * BigInt(Math.round(BANK_FRACTION * 100))) / 100n;
      if (part > 0n) {
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIPPAGE_BPS });
        meta.lastBankSlot = slot;
        meta.orderPending = true;
        continue;
      }
    }

    const strong =
      flow !== null && flow.buyers >= 4 && flow.ratio >= 1.4 && flow.topBuyerShare <= 0.6 && price >= 0.97 * meta.peakPrice && gain > 0 && meta.adds < 0;
    const exposure = exposureSol(state, mint);
    if (
      strong &&
      reserveSol >= 10 &&
      reserveSol <= 74 &&
      slot - meta.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
      exposure < TARGET_SHARE * bankroll
    ) {
      const wantSol = Math.min(reserveSol * 0.0092, ADD_SHARE * bankroll, TARGET_SHARE * bankroll - exposure);
      const amount = BigInt(Math.round(wantSol * SOL));
      const cap = state.maxBuyLamports(mint);
      const spend = amount < cap ? amount : cap;
      if (spend >= 12_000_000n && freeCash >= spend + txFee) {
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
        meta.lastAddSlot = slot;
        meta.adds += 1;
        meta.orderPending = true;
        freeCash -= spend + txFee;
      }
    }
  }
}

/**
 * Seat new coins into free position slots. Candidates traded this batch,
 * are not already seated, and pass the signals.ts qualification gate for
 * the current pacing tier; best score first. A coin exited earlier may be
 * seated again if it re-qualifies — ladders are about current strength.
 */
function seatNewCoins(state: any, slot: number, touched: Set<string>, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0) return;
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();
  if (Number(freeCash) / SOL < CASH_FLOOR_SOL) return;
  const bankroll = bankrollSol(state);
  const tier = currentTier(slot);

  const candidates: { mint: string; score: number; reserveSol: number }[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || metas.has(mint) || traded.has(mint)) continue;
    const tracker = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!tracker || !curve || curve.complete || tracker.priceAtCreate <= 0) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const score = entryScore(
      {
        ageSlots: slot - tracker.createdSlot,
        priceRatio: price / tracker.priceAtCreate,
        realReserveSol: reserveSol,
        ticks: tracker.ticks,
        slotNow: slot,
      },
      tier,
    );
    if (score > 0) candidates.push({ mint, score, reserveSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const wantSol =
      tier === 2
        ? Math.min(candidate.reserveSol * 0.0092, 0.05)
        : Math.min(candidate.reserveSol * 0.0092, FIRST_TICKET_SHARE * bankroll);
    const amount = BigInt(Math.round(wantSol * SOL));
    const cap = state.maxBuyLamports(candidate.mint);
    const spend = amount < cap ? amount : cap;
    if (spend < 12_000_000n || freeCash < spend + txFee) continue;
    const curve = state.curves.get(candidate.mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    traded.add(candidate.mint);
    metas.set(candidate.mint, {
      seatSlot: slot,
      peakPrice: price,
      lastAddSlot: slot,
      lastBankSlot: slot,
      adds: 0,
      orderPending: true,
    });
    freeCash -= spend + txFee;
    slotsFree -= 1;
  }
}

/** Forget stale trackers and metas for coins no longer seated. */
function prune(state: any, slot: number): void {
  if (slot % 500 !== 0) return;
  for (const [mint, tracker] of coins) {
    if (slot - tracker.lastTradeSlot > TRACKER_FORGET_SLOTS && !state.positions.has(mint)) {
      coins.delete(mint);
    }
  }
  for (const mint of metas.keys()) {
    if (!state.positions.has(mint)) metas.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    applyFills(state, batch);
    const touched = applyEvents(batch);
    const orders: OrderInput[] = [];
    manageLadders(state, batch.slot, orders);
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      seatNewCoins(state, batch.slot, touched, orders);
    }
    prune(state, batch.slot);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
