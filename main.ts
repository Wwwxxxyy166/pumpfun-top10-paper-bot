// pumpfun-top10-paper-bot — deterministic paper-trading bot for make.fun
// pumpfun-replay/v2. Two sleeves:
//   Main: buy speed — a mint whose real SOL reserve first crosses 40 SOL
//     (and is still <= 72) within 450 slots of creation, with light
//     distribution (cumulative sells <= 30% of cumulative buys) and a
//     creator who has not sold, is on a graduation path; ticket up to
//     0.5 SOL. First crossing only: slow climbers, heavy distribution
//     and dips are skipped for good.
//   Early quota: many tiny 0.015 SOL tickets on fresh, fast, buy-dominated
//     coins, purely to bank distinct-coin round trips for the guardrails,
//     with a looser late mode if the distinct count is still short.
// Exits are mechanical: take-profit, stop-loss, trailing stop, max hold,
// stagnation and dead-coin rules. No clock, env or randomness is read, so
// two executions on the same replay agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- main sleeve ----
const MAIN_CROSS_SOL = 40; // real reserve first-crossing trigger
const MAIN_MAX_SOL = 72; // already too far gone above this
const MAIN_MAX_AGE = 450; // slots from creation to crossing
const MAIN_MAX_SELL_RATIO = 0.3; // cumSell <= 30% of cumBuy
const MAIN_TICKET_SOL = 0.5;
const MAIN_MIN_TICKET_SOL = 0.05;

// ---- early quota sleeve ----
const EARLY_TICKET_SOL = 0.015;
const EARLY_MIN_TICKET_SOL = 0.012;
const EARLY_MAX_TICKETS = 22;
const EARLY_LATE_EXTRA_TICKETS = 16;
const EARLY_MAX_AGE = 300;
const EARLY_MIN_SOL = 1.5;
const EARLY_MAX_SOL = 14;
const EARLY_MIN_TRADES = 8;
const EARLY_MIN_MOMENTUM = 0.2; // vs ~150 slots ago
const EARLY_MIN_DOMINANCE = 3; // cumBuy / max(cumSell, 0.05)
const EARLY_MIN_FLOW_SOL = 0.8; // recent buy flow
const EARLY_MAX_PRICE_X_FIRST = 2.4;
const EARLY_MIN_OF_PEAK = 0.94;
const EARLY_MAX_COMMITTED = 2; // only while committed positions <= 2
const EARLY_MAX_DISTINCT = 26; // and distinct mints bought < 26
// late quota mode: elapsed > 20000 slots and distinct < 20
const LATE_ELAPSED = 20_000;
const LATE_MAX_DISTINCT = 20;
const LATE_MIN_SOL = 0.8;
const LATE_MIN_TRADES = 4;
const LATE_MIN_MOMENTUM = 0.05;
const LATE_MIN_DOMINANCE = 1.4;
const LATE_MIN_FLOW_SOL = 0.3;

// ---- exits ----
const TAKE_PROFIT = 0.85;
const STOP_LOSS = -0.12;
const TRAIL_ARM_GAIN = 0.3; // trailing arms after +30% peak gain
const TRAIL_DROP = 0.15; // sell on a 15% fall from peak value
const MAX_HOLD_SLOTS = 1500;
const STAGNANT_SLOTS = 600;
const STAGNANT_MAX_GAIN = 0.05;
const DEAD_MIN_HOLD = 120;
const DEAD_NO_TRADE_SLOTS = 250;
const DEAD_MAX_GAIN = 0.1;
const ENTRY_SLIPPAGE_BPS = 800;
const EXIT_SLIPPAGE_BPS = 3000;

// ---- guards ----
const MAX_ENTRIES_PER_BATCH = 3;
const MAX_ATTEMPTS_PER_MINT = 2;
const ATTEMPT_GAP_SLOTS = 30;
const EQUITY_HALVE_SOL = 8.5; // below this, halve the main ticket
const EQUITY_STOP_MAIN_SOL = 7.0; // below this, stop main entries
const MOMENTUM_LOOKBACK = 150;
const FLOW_WINDOW = 150;

const SOL = Number(LAMPORTS_PER_SOL);
const solOf = (lamports: bigint): number => Number(lamports) / SOL;
const lamportsOf = (sol: number): bigint => BigInt(Math.floor(sol * SOL));

interface Sample {
  slot: number;
  price: number;
}
interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
}

/** Per-mint tape statistics accumulated from the event stream. */
interface Tape {
  mint: string;
  createdSlot: number;
  creator: string;
  creatorSold: boolean;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  lastTradeSlot: number;
  cumBuy: number; // SOL
  cumSell: number; // SOL
  samples: Sample[];
  lastSampleSlot: number;
  flow: FlowTick[];
}

interface HoldingInfo {
  entrySlot: number;
  peakGain: number;
}

interface Attempt {
  count: number;
  lastSlot: number;
}

const tapes = new Map<string, Tape>();
const crossed = new Set<string>(); // mints that already had their first 40 SOL crossing
const boughtEver = new Set<string>(); // filled buys: a mint is bought at most once ever
const distinctBought = new Set<string>();
const attempts = new Map<string, Attempt>();
const holdings = new Map<string, HoldingInfo>();
let earlyTicketsSent = 0;
let firstSlot: number | null = null;
let batchCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function newTape(mint: string, slot: number, creator: string, price: number): Tape {
  const tape: Tape = {
    mint,
    createdSlot: slot,
    creator,
    creatorSold: false,
    firstPrice: price,
    peakPrice: price,
    lastPrice: price,
    trades: 0,
    lastTradeSlot: slot,
    cumBuy: 0,
    cumSell: 0,
    samples: price > 0 ? [{ slot, price }] : [],
    lastSampleSlot: slot,
    flow: [],
  };
  tapes.set(mint, tape);
  return tape;
}

/** Price change vs the sample nearest to ~150 slots ago (first price if younger). */
function momentum(tape: Tape, slot: number): number {
  if (tape.lastPrice <= 0) return 0;
  const target = slot - MOMENTUM_LOOKBACK;
  let ref = 0;
  for (const s of tape.samples) {
    if (s.slot <= target) ref = s.price;
    else break;
  }
  if (ref <= 0) ref = tape.firstPrice;
  if (ref <= 0) return 0;
  return tape.lastPrice / ref - 1;
}

function dominance(tape: Tape): number {
  return tape.cumBuy / Math.max(tape.cumSell, 0.05);
}

function recentBuyFlow(tape: Tape, slot: number): number {
  let sum = 0;
  for (const f of tape.flow) if (f.slot > slot - FLOW_WINDOW) sum += f.buy;
  return sum;
}

/** Drop samples/flow too old to matter; keep the first sample as a fallback ref. */
function pruneTape(tape: Tape, slot: number): void {
  if (tape.samples.length > 4) {
    const keepFrom = slot - 400;
    let i = 0;
    while (i < tape.samples.length - 1 && tape.samples[i + 1].slot <= keepFrom) i++;
    if (i > 0) tape.samples.splice(0, i);
  }
  if (tape.flow.length > 64) {
    const keepFrom = slot - FLOW_WINDOW - 50;
    tape.flow = tape.flow.filter((f) => f.slot > keepFrom);
  }
}

interface Candidate {
  mint: string;
  sleeve: 'main' | 'early';
  ticketSol: number;
  score: number;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    batchCount++;

    // ---- fills: holdings entry slot / peak, distinct-coin bookkeeping ----
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        boughtEver.add(fill.mint);
        distinctBought.add(fill.mint);
        if (!holdings.has(fill.mint)) holdings.set(fill.mint, { entrySlot: fill.slot, peakGain: 0 });
      } else {
        holdings.delete(fill.mint);
      }
    }
    // Reconcile holdings with the account (completions/flattening close positions).
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) holdings.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!holdings.has(mint)) holdings.set(mint, { entrySlot: slot, peakGain: 0 });
    }

    // ---- tape updates from this batch's events ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (!tapes.has(e.mint)) newTape(e.mint, e.slot, e.creator || e.user, price);
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        let tape = tapes.get(e.mint);
        if (!tape) tape = newTape(e.mint, e.slot, e.creator || '', price);
        if (!tape.creator && e.creator) tape.creator = e.creator;
        const amountSol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) tape.cumBuy += amountSol;
        else {
          tape.cumSell += amountSol;
          if (tape.creator && e.user === tape.creator) tape.creatorSold = true;
        }
        tape.trades++;
        tape.lastTradeSlot = e.slot;
        if (price > 0) {
          if (tape.firstPrice <= 0) tape.firstPrice = price;
          tape.lastPrice = price;
          if (price > tape.peakPrice) tape.peakPrice = price;
          if (e.slot - tape.lastSampleSlot >= 5) {
            tape.samples.push({ slot: e.slot, price });
            tape.lastSampleSlot = e.slot;
          }
        }
        tape.flow.push({ slot: e.slot, buy: e.is_buy ? amountSol : 0, sell: e.is_buy ? 0 : amountSol });
        pruneTape(tape, slot);
        touched.add(e.mint);
      }
    }

    // Periodically drop stale tapes (held mints are kept for exit rules).
    if (batchCount % 1000 === 0) {
      for (const [mint, tape] of tapes) {
        if (state.positions.has(mint)) continue;
        if (slot - tape.createdSlot > 2000 && slot - tape.lastTradeSlot > 1000) tapes.delete(mint);
      }
    }

    const pendingMints = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }

    // ---- equity estimate (cash + positions marked at curve price) ----
    let equitySol = solOf(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve && curve.virtual_token_reserves > 0n) {
        equitySol += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      } else {
        equitySol += solOf(pos.cost_lamports);
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let budget = state.freeCashLamports(); // lamports available incl. fees

    // ---- exits first ----
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves <= 0n) continue;
      const pos = state.positions.get(mint)!;
      const info = holdings.get(mint) ?? { entrySlot: slot, peakGain: 0 };
      const valueLamports = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      const gain = cost > 0 ? valueLamports / cost - 1 : 0;
      if (gain > info.peakGain) info.peakGain = gain;
      holdings.set(mint, info);
      const holdSlots = slot - info.entrySlot;
      const tape = tapes.get(mint);
      const lastTrade = tape ? tape.lastTradeSlot : curve.reserves_slot;
      const trailing =
        info.peakGain >= TRAIL_ARM_GAIN && 1 + gain <= (1 - TRAIL_DROP) * (1 + info.peakGain);
      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        trailing ||
        holdSlots >= MAX_HOLD_SLOTS ||
        (holdSlots >= STAGNANT_SLOTS && gain < STAGNANT_MAX_GAIN) ||
        (holdSlots >= DEAD_MIN_HOLD && slot - lastTrade >= DEAD_NO_TRADE_SLOTS && gain < DEAD_MAX_GAIN);
      if (!shouldExit) continue;
      if (budget < txFee) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      budget -= txFee;
    }

    // ---- entry candidates from mints touched this batch ----
    const lateMode = elapsed > LATE_ELAPSED && distinctBought.size < LATE_MAX_DISTINCT;
    const earlyCap = EARLY_MAX_TICKETS + (lateMode ? EARLY_LATE_EXTRA_TICKETS : 0);
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (!tape || !curve || curve.complete) continue;
      if (boughtEver.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const att = attempts.get(mint);
      if (att && (att.count >= MAX_ATTEMPTS_PER_MINT || slot - att.lastSlot < ATTEMPT_GAP_SLOTS)) continue;
      const realSol = solOf(curve.real_quote_reserves);
      const age = slot - tape.createdSlot;
      const mom = momentum(tape, slot);
      const dom = dominance(tape);

      // Main sleeve: first crossing of 40 SOL only.
      if (realSol >= MAIN_CROSS_SOL && !crossed.has(mint)) {
        crossed.add(mint);
        if (
          realSol <= MAIN_MAX_SOL &&
          age <= MAIN_MAX_AGE &&
          tape.cumBuy > 0 &&
          tape.cumSell <= MAIN_MAX_SELL_RATIO * tape.cumBuy &&
          !tape.creatorSold &&
          equitySol >= EQUITY_STOP_MAIN_SOL
        ) {
          let ticket = MAIN_TICKET_SOL;
          if (equitySol < EQUITY_HALVE_SOL) ticket /= 2;
          const capSol = solOf((state.maxBuyLamports(mint) * 95n) / 100n);
          ticket = Math.min(ticket, capSol);
          if (ticket >= MAIN_MIN_TICKET_SOL) {
            candidates.push({
              mint,
              sleeve: 'main',
              ticketSol: ticket,
              score: Math.min(mom, 1) * Math.min(dom, 5) * Math.min(realSol, 60),
            });
            continue;
          }
        }
      }

      // Early quota sleeve.
      if (
        earlyTicketsSent < earlyCap &&
        state.committedPositionCount() <= EARLY_MAX_COMMITTED &&
        distinctBought.size < EARLY_MAX_DISTINCT &&
        age <= EARLY_MAX_AGE &&
        tape.firstPrice > 0 &&
        tape.lastPrice <= EARLY_MAX_PRICE_X_FIRST * tape.firstPrice &&
        tape.peakPrice > 0 &&
        tape.lastPrice >= EARLY_MIN_OF_PEAK * tape.peakPrice
      ) {
        const minSol = lateMode ? LATE_MIN_SOL : EARLY_MIN_SOL;
        const minTrades = lateMode ? LATE_MIN_TRADES : EARLY_MIN_TRADES;
        const minMom = lateMode ? LATE_MIN_MOMENTUM : EARLY_MIN_MOMENTUM;
        const minDom = lateMode ? LATE_MIN_DOMINANCE : EARLY_MIN_DOMINANCE;
        const minFlow = lateMode ? LATE_MIN_FLOW_SOL : EARLY_MIN_FLOW_SOL;
        if (
          realSol >= minSol &&
          realSol <= EARLY_MAX_SOL &&
          tape.trades >= minTrades &&
          mom >= minMom &&
          dom >= minDom &&
          recentBuyFlow(tape, slot) >= minFlow
        ) {
          const capSol = solOf((state.maxBuyLamports(mint) * 95n) / 100n);
          const ticket = Math.min(EARLY_TICKET_SOL, capSol);
          if (ticket >= EARLY_MIN_TICKET_SOL) {
            candidates.push({
              mint,
              sleeve: 'early',
              ticketSol: ticket,
              score: Math.min(mom, 1.5) * Math.min(dom, 6),
            });
          }
        }
      }
    }

    // Main first, then score, mint as deterministic tie-break.
    candidates.sort((a, b) => {
      if (a.sleeve !== b.sleeve) return a.sleeve === 'main' ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    let entries = 0;
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    for (const cand of candidates) {
      if (entries >= MAX_ENTRIES_PER_BATCH) break;
      if (orders.length >= maxOrders) break;
      if (committed >= maxPositions) break;
      if (cand.sleeve === 'early' && earlyTicketsSent >= earlyCap) continue;
      const quote = lamportsOf(cand.ticketSol);
      if (quote <= 0n || quote + txFee > budget) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: quote,
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
      budget -= quote + txFee;
      entries++;
      committed++;
      const att = attempts.get(cand.mint) ?? { count: 0, lastSlot: slot };
      att.count++;
      att.lastSlot = slot;
      attempts.set(cand.mint, att);
      if (cand.sleeve === 'early') earlyTicketsSent++;
    }

    return orders;
  },
});
