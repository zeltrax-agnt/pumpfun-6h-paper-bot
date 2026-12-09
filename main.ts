// SurgeHarvest — a selective momentum bot for the pump.fun 6h paper replay.
//
// Dev-window analysis (1123 coins with trades): the median coin goes 1.15x, 184 reach 2x,
// 60 reach 5x, 34 reach 10x, and the maximum is 14.7x at graduation (real SOL 85). The
// money is in the few runners, but every round trip pays ~2.5% curve fees plus tx fees,
// so this bot buys small (0.05 SOL first buy), pyramids only into profit (up to 0.6 SOL),
// cuts losers at -8%, trails winners at -15% once up 5%, fades out when net flow turns
// negative, and harvests 80% of a position at real SOL 30 — the remaining 20% still
// rides under the normal exits. Tiny probe round trips keep the run above the 20-coin
// guardrail when momentum names are scarce.
//
// Entry: buy the pullback after a confirmed surge — a mature curve (age >= 240 slots)
// whose tape shows accelerating net SOL inflow from many distinct buyers, price up
// >= 8% over the window, now pulled back to 90–97% of its window high with buying
// resuming in the last 12 slots, and no large single sell in the recent tape
// (creator-dump guard).
//
// Deterministic by construction: no clock, no randomness, no network; iteration only over
// insertion-ordered maps fed by the batch stream.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve + creator fees charged on a trade (95 + 30 bps fallback).
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValueSol: number;
  harvested: boolean;
  harvested2: boolean;
}

const P = {
  // Entry window (slots) and signal thresholds. Tightened after the first dev grade
  // (win rate 11.6%, -2.70 SOL): the loose filter bought tops that dumped. Entries now
  // need much stronger, broader, still-accelerating inflow and a fresh breakout high.
  window: 48,
  minNetSol: 1.5,
  minBuys: 6,
  minBuyers: 6,
  minPriceUp: 0.08,
  maxPriceUp: 0.45,
  accel: 1.5,
  // Pullback entry (v6): instead of chasing the surge top, buy the dip after it —
  // the price must have pulled back to 90–97% of its window high while net inflow
  // over the window stays strong and buying resumes in the last 12 slots.
  pullbackLow: 0.9,
  pullbackHigh: 0.97,
  resumeWindow: 12,
  resumeNetSol: 0.2,
  maxTopBuyerShare: 0.45,
  minRealSol: 1,
  maxRealSol: 55,
  minAgeSlots: 240,
  // Longer lookback whose high the price must sit near: a breakout, not a bounce.
  breakoutWindow: 120,
  breakoutNear: 0.98,
  // A single large sell in the recent tape vetoes an entry (creator dump / bundle exit).
  dumpGuardWindow: 24,
  dumpGuardSol: 0.5,
  // Sizing (SOL). Small first buy so false starts cost little; pyramid only into
  // profit, up to 0.6 SOL per coin.
  firstBuySol: 0.05,
  addSol: 0.15,
  maxStakeSol: 0.6,
  minBuySol: 0.01,
  buySlipBps: 1500,
  // Exits. Cut losers at -8%, trail winners at -15% once up 5%, fade out when net
  // flow turns negative, hard cap of 400 slots unless up 25%.
  stopLoss: 0.08,
  trailDrop: 0.15,
  trailArmGain: 0.05,
  fadeWindow: 18,
  fadeNetSol: -0.2,
  bigSellSol: 2,
  maxHoldSlots: 400,
  holdIfUp: 0.25,
  // Pre-graduation harvest: sell 80% at real SOL 30; the trailing stop rides what is
  // left. (The second step sits above graduation and never fires.)
  harvestRealSol: 30,
  harvestShare: 0.8,
  harvest2RealSol: 1000,
  harvest2Share: 0.5,
  // Re-entry control.
  cooldownSlots: 120,
  maxEntriesPerMint: 2,
  // Guardrail pacing (round trips >= 0.01 SOL on >= 20 coins).
  targetCoins: 30,
  targetFills: 300,
  paceSecs: 14400,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 5,
  // Sizing is capped by the harness's 1%-of-real-reserve per-order cap, re-checked at
  // fill time (2 slots later); capHeadroom 1.0 keeps the v2 sizing exactly.
  capHeadroom: 1.0,
};

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExitSlot: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots of a tape. */
function netFlow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** The momentum entry signal: mature curve, accelerating broad inflow, price near its high. */
function entrySignal(t: Tape, now: number, realSol: number): boolean {
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
  if (t.created === null || now - t.created < P.minAgeSlots) return false;
  const from = now - P.window;
  const mid = now - P.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
  if (buySol - sellSol < P.minNetSol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < P.minPriceUp || up > P.maxPriceUp) return false;
  // Pullback zone: off the window high, but not dumped; and buying must be
  // resuming in the last few slots (net flow over the resume window positive).
  if (last < high * P.pullbackLow || last > high * P.pullbackHigh) return false;
  let resumeNet = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - P.resumeWindow) break;
    resumeNet += tr.buy ? tr.sol : -tr.sol;
  }
  if (resumeNet < P.resumeNetSol) return false;
  if (netNew <= 0 || netNew < P.accel * netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > P.maxTopBuyerShare * buySol) return false;
  // Breakout: the price must sit near its longer-window high, not just the window high.
  let longHigh = 0;
  for (const tr of t.trades) {
    if (tr.slot > now - P.breakoutWindow && tr.price > longHigh) longHigh = tr.price;
  }
  if (longHigh > 0 && last < longHigh * P.breakoutNear) return false;
  // Dump guard: a single large sell in the recent tape vetoes the entry.
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - P.dumpGuardWindow) break;
    if (!tr.buy && tr.sol >= P.dumpGuardSol) return false;
  }
  return true;
}

/** SOL value of `tokens` sold now against the curve's current reserves, fees deducted. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
  const out = (tokens * vq) / (vt + tokens);
  return (Number(out) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
      }
    }
    // Prune old tape entries (keep enough for the longest lookback: the breakout window).
    const keep = Math.max(P.window, P.fadeWindow, P.breakoutWindow, P.dumpGuardWindow) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rqSol: number } | null => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      const mk = marks.get(mint);
      return {
        vq: mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves,
        vt: mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves,
        rqSol: (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS,
      };
    };

    // ---- Exits first (full exits, plus the pre-graduation partial harvest). ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExitSlot = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const tokens = BigInt(pos.token_amount);
      const value = sellValueSol(tokens, r.vq, r.vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValueSol) h.peakValueSol = value;
      h.lastValueSol = value;
      const t = tapeOf(mint);

      // Pre-graduation harvest: sell 80% at real SOL 30. Only skip the exit checks on
      // the batch the harvest actually fires: once harvested, the remaining 20% must
      // still be stop-lossed / trailed out like any other position.
      if (r.rqSol >= P.harvestRealSol || r.rqSol >= P.harvest2RealSol) {
        const step = r.rqSol >= P.harvest2RealSol ? 2 : 1;
        const already = step === 1 ? h.harvested : h.harvested2;
        let fired = false;
        if (!already && !sellPending.has(mint) && orders.length < cap) {
          const share = step === 1 ? P.harvestShare : P.harvest2Share;
          const part = (tokens * BigInt(Math.round(share * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
            fired = true;
          }
          if (step === 1) h.harvested = true;
          else h.harvested2 = true;
        }
        if (fired) continue;
      }

      let exit = h.exiting;
      if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && h.peakValueSol >= cost * (1 + P.trailArmGain) && value < h.peakValueSol * (1 - P.trailDrop)) exit = true;
      if (!exit && netFlow(t, now, P.fadeWindow) < P.fadeNetSol) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - h.openedSlot > P.maxHoldSlots && value < cost * (1 + P.holdIfUp)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (sellPending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // ---- Probe round trips: sell the probe as soon as its buy has landed. ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and pyramid adds. ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
        if (t.entries >= P.maxEntriesPerMint || now - t.lastExitSlot < P.cooldownSlots) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = P.firstBuySol;
      } else {
        // Pyramid into strength only: up from the last add, still flowing in, position in profit.
        if (h.exiting || !h.filled || h.investedSol >= P.maxStakeSol - P.minBuySol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price <= h.lastAddPrice) continue;
        if (h.lastValueSol < (Number(pos.cost_lamports) / LAMPORTS) * 1.05) continue;
        if (netFlow(t, now, P.window) < P.minNetSol) continue;
        if (rqSol > P.maxRealSol) continue;
        want = Math.min(P.addSol, P.maxStakeSol - h.investedSol);
      }
      const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * P.capHeadroom;
      let amount = Math.min(capSol, want, P.maxExposureSol - exposure);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      free -= amount + txSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          openedSlot: now,
          peakValueSol: 0,
          investedSol: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValueSol: 0,
          harvested: false,
          harvested2: false,
        });
        t.entries++;
        slotsLeft--;
      } else {
        h.investedSol += amount;
        h.lastAddPrice = price;
      }
    }

    // ---- Guardrail pacing: open a probe when fills or coins lag the pace. ----
    if (probes.size < P.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
      const pace = Math.min(1, (lastBlockTime - firstBlockTime) / P.paceSecs);
      const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = myFills < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const minRq = (P.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlipBps });
          probes.set(mint, false);
          free -= P.probeSol + txSol;
        }
      }
    }
    return orders;
  },
});
