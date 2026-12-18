// signals.ts — pumpfun-replay signal library (no imports)

export interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

export interface CoinView {
  ageSlots: number;
  priceRatio: number;      // priceNow / priceAtCreate
  realReserveSol: number;
  ticks: TradeTick[];
  slotNow: number;
}

// ── Flow statistics over a trailing window ────────────────────────────────────
export function flowStats(
  ticks: TradeTick[],
  slotNow: number,
  windowSlots: number
): {
  buyers: number; buySol: number; sellSol: number;
  ratio: number; topBuyerShare: number; trades: number; lastTradeAge: number;
} {
  const cutoff = slotNow - windowSlots;
  const w = ticks.filter(t => t.slot >= cutoff);

  if (w.length === 0) {
    return { buyers: 0, buySol: 0, sellSol: 0, ratio: 0,
             topBuyerShare: 0, trades: 0, lastTradeAge: windowSlots };
  }

  let buySol = 0, sellSol = 0;
  const buyerMap: Record<string, number> = {};

  for (const t of w) {
    if (t.isBuy) {
      buySol += t.sol;
      buyerMap[t.user] = (buyerMap[t.user] ?? 0) + t.sol;
    } else {
      sellSol += t.sol;
    }
  }

  const buyers = Object.keys(buyerMap).length;
  const topBuyerSol = buyers > 0 ? Math.max(...Object.values(buyerMap)) : 0;
  // topBuyerShare: fraction of buy volume from single wallet — high = whale / creator pump
  const topBuyerShare = buySol > 0 ? topBuyerSol / buySol : 0;

  const lastTick = w.reduce((a, b) => (a.slot > b.slot ? a : b));
  const lastTradeAge = slotNow - lastTick.slot;

  const ratio = sellSol > 0 ? buySol / sellSol : (buySol > 0 ? 99 : 0);

  return { buyers, buySol, sellSol, ratio, topBuyerShare, trades: w.length, lastTradeAge };
}

// ── Entry scoring ─────────────────────────────────────────────────────────────
// Hand-revised after dev grading: the first version bought early momentum
// on 457 coins and lost 18.5% to fees and mean reversion. The dev data says
// the only segment with positive forward drift is graduation momentum:
// coins whose real reserve has already reached roughly 30 SOL (price about
// 4x creation) still have the run to curve completion near 85 SOL ahead of
// them, and most coins never get there. So tier 0 only buys that segment,
// tier 1 lowers the reserve bar when breadth pace demands it, and tier 2 is
// a small-stake early-flow filler used only to reach twenty round trips.
// Returns -1 to reject, else a score in (0, 1], higher is better.
export function entryScore(v: CoinView, tier: number): number {
  const { ageSlots, priceRatio, realReserveSol } = v;
  const flow = flowStats(v.ticks, v.slotNow, 120);

  if (tier === 2) {
    // Breadth filler: young coin, proven multi-buyer inflow, tiny stake.
    if (ageSlots > 160 || realReserveSol < 1.5) return -1;
    if (priceRatio > 2.6 || flow.buyers < 3) return -1;
    if (flow.ratio < 1.5 || flow.topBuyerShare > 0.7) return -1;
    if (flow.lastTradeAge > 30) return -1;
    return 0.35 + 0.3 * Math.min(flow.buyers / 8, 1) + 0.2 * Math.min(flow.ratio / 4, 1);
  }

  // Graduation momentum (tier 0 strict, tier 1 pace-relaxed).
  const minReserve = tier === 0 ? 18 : 10;
  if (realReserveSol < minReserve) return -1;
  // Reserve 24-70 SOL is the runway; past ~70 the completion pop is near
  // and a two-slot latency fill risks buying the migration print itself.
  if (realReserveSol > 72) return -1;
  if (ageSlots > (tier === 0 ? 120 : 3_000)) return -1;
  // Price ratio tracks reserve on the curve (about 4x at 30 SOL); a ratio
  // far above that for the reserve means the print already ran away.
  if (priceRatio > 11) return -1;
  // Demand must still be present, not a single wallet marking the curve.
  if (flow.buyers < (tier === 0 ? 8 : 5) || flow.topBuyerShare > 0.62) return -1;
  // Refuse to catch a dump: recent sell volume may not dominate buys.
  if (flow.ratio < (tier === 0 ? 2.0 : 1.3)) return -1;
  if (flow.lastTradeAge > 60) return -1;

  const reserveScore = Math.min(Math.log(realReserveSol / minReserve + 1) / Math.log(3), 1);
  const breadthScore = Math.min(flow.buyers / 10, 1);
  const flowScore = Math.min(flow.ratio / 3, 1);
  return 0.45 * reserveScore + 0.3 * breadthScore + 0.25 * flowScore;
}

// Position sizing: stake scales with reserve because the harness caps an
// order at 1% of real reserve; stay at 0.92% for latency headroom. Core
// graduation tickets may reach 0.42 SOL (the segment is rare and selective,
// so variance has to come from size, not trade count). Fillers stay tiny.
export function stakeSol(score: number, realReserveSol: number, tier: number): number {
  if (score <= 0) return 0;
  const reserveCap = realReserveSol * 0.0092;
  const hardCap = tier === 0 ? 0.42 : tier === 1 ? 0.26 : 0.05;
  const conviction = tier === 2 ? 0.8 : 0.72 + 0.28 * score;
  const raw = Math.min(reserveCap, hardCap) * conviction;
  if (raw < 0.012) return 0;
  return Math.round(raw * 1000) / 1000;
}

// Exits for a graduation run: the move to completion can be several x, so
// take-profit is far (+60% in signals; main banks half at +35% and runs the
// rest to +120%), the stop is -18% (curve noise at this reserve is large),
// trailing arms at +25% peak with 12 points of giveback, time exit is
// 1800 slots, and 400 slots without a trade means the run is dead.
export function exitReason(args: {
  entryPrice: number;
  priceNow: number;
  peakPrice: number;
  holdSlots: number;
  lastTradeAge: number;
  tookPartial: boolean;
}): 'tp' | 'sl' | 'trail' | 'time' | 'stale' | null {
  const { entryPrice, priceNow, peakPrice, holdSlots, lastTradeAge, tookPartial } = args;
  const gain = priceNow / entryPrice - 1;
  const peakGain = peakPrice / entryPrice - 1;
  if (gain >= 0.6) return 'tp';
  if (gain <= -0.18) return 'sl';
  if (peakGain >= 0.25 && gain < peakGain - 0.12) return 'trail';
  if (holdSlots >= (tookPartial ? 2600 : 1800)) return 'time';
  if (lastTradeAge >= 400) return 'stale';
  return null;
}
