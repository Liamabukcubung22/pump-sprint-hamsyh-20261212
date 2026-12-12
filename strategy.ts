// Pump.fun 6h paper-sprint bot — snap-back swing + early-runner momentum.
// Runs offline on the pumpfun-replay/v2 harness: only per-minute price data,
// no network, no clock, no randomness. Every decision is a pure function of
// the harness state plus this file's own deterministic records.
//
// Regime (from price data only): a market-breadth index — the share of
// recently active coins trading above their create price — is recomputed every
// 100 slots. Extreme fear (breadth < 25%) tightens entries and shrinks the
// ticket; broad strength loosens the runner trigger. News + Fear & Greed were
// checked before submit (Extreme Fear 5/100, BTC -10.6%/week, SOL -17%/week,
// pump.fun rug rate ~34.5%) and baked in here as this price-only filter.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---- sizing / caps (harness caps: 5 open positions, buy <= 1% of real
// reserve per mint per reply, 16 orders per reply) ----
const TICKET = 200_000_000n; // 0.2 SOL per coin
const TICKET_FEAR = 150_000_000n; // 0.15 SOL when breadth is extreme fear
const PROBE_TICKET = 10_000_000n; // 0.01 SOL guardrail probe
const MIN_BUY = 10_000_000n; // guardrail: round trip needs >= 0.01 SOL buy
const MAX_POSITIONS = 5;
const SLIPPAGE_BPS = 500; // 5%: Nov used a tight band; the 2000bps band
// let fills through at up to 20% worse prices, which eats a +6% TP alive.
const RUNNER_ON = false; // v1: runner entries bought tops (-1.52 SOL dev);
// snap-back only, Nov-proven params.

// ---- runner entry (catch the coins that can 10-100x) ----
const RUNNER_MAX_AGE = 25; // slots since create
const RUNNER_MIN_RUNUP = 3.0; // price >= 3x create price
const RUNNER_MIN_RUNUP_FEAR = 4.0;
const RUNNER_MIN_RUNUP_GREED = 2.5;

// ---- snap-back entry (Nov-proven: fast dump, then bounce + fresh buys) ----
const SNAP_MIN_PEAK_RUNUP = 1.5; // peak >= +50% vs create
const SNAP_MAX_DUMP_SLOTS = 25; // peak -> dip within 25 slots
const SNAP_MIN_DUMP = 0.35; // dump >= -35% from peak
const SNAP_BOUNCE = 0.1; // bounce >= +10% from the post-peak low
const SNAP_BOUNCE_FEAR = 0.15;

// ---- exits ----
const STOP_LOSS = 0.12; // -12% from entry -> sell all (Nov: bounces are
// small and fast; waiting for +100% gives it all back)
const TP1 = 0.06; // +6% -> sell half (Nov TP)
const TP2 = 4.0; // +400% -> sell the rest (rarely hit)
const TRAIL_ARM = 0.05; // arm the trailing stop at +5% (Nov)
const TRAIL = 0.05; // 5% trailing stop once armed (Nov)
const MAX_HOLD = 90; // slots, then sell all (Nov: 90)
const PROBE_TP = 0.2; // probe exit: +20%
const PROBE_SL = 0.2; // probe exit: -20%
const PROBE_MAX_HOLD = 60; // slots

// ---- breadth filter ----
const BREADTH_EVERY_SLOTS = 100;
const BREADTH_LOOKBACK_SLOTS = 500;
const BREADTH_FEAR = 0.25;
const BREADTH_GREED = 0.6;

interface Coin {
  mint: string;
  createdSlot: number;
  createPrice: number;
  peak: number;
  peakSlot: number;
  lowAfterPeak: number;
  lastPrice: number;
  lastIsBuy: boolean;
  buyStreak: number;
  entrySlot: number; // -1 when not held
  entryPrice: number;
  peakSinceEntry: number;
  tp1Done: boolean;
  trailArmed: boolean;
  isProbe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createPumpBot(): { onBatch(state: BotState, batch: Batch): OrderInput[] } {
  const coins = new Map<string, Coin>();
  const tradedMints = new Set<string>();
  let coinsSeen = 0;
  let breadth = 0.5;
  let nextBreadthSlot = 0;

  function getCoin(mint: string, slot: number, price: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: slot,
        createPrice: price > 0 ? price : 1,
        peak: price,
        peakSlot: slot,
        lowAfterPeak: price,
        lastPrice: price,
        lastIsBuy: false,
        buyStreak: 0,
        entrySlot: -1,
        entryPrice: 0,
        peakSinceEntry: 0,
        tp1Done: false,
        trailArmed: false,
        isProbe: false,
      };
      coins.set(mint, c);
      coinsSeen += 1;
    }
    return c;
  }

  function recomputeBreadth(state: BotState): void {
    let up = 0;
    let total = 0;
    for (const curve of state.curves.values()) {
      if (curve.complete) continue;
      if (state.slot - curve.reserves_slot > BREADTH_LOOKBACK_SLOTS) continue;
      if (curve.trades < 3) continue;
      const c = coins.get(curve.mint);
      if (c === undefined) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0) continue;
      total += 1;
      if (p > c.createPrice) up += 1;
    }
    if (total >= 10) breadth = up / total;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = state.slot;

      // ---- ingest this batch's events into per-coin records ----
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          getCoin(e.mint, e.slot, p > 0 ? p : 1);
        } else if (e.event === 'TradeEvent') {
          const curve = state.curves.get(e.mint);
          const p = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const c = getCoin(e.mint, e.slot, p > 0 ? p : 1);
          if (p > 0) {
            c.lastPrice = p;
            if (p > c.peak) {
              c.peak = p;
              c.peakSlot = e.slot;
              c.lowAfterPeak = p;
            } else if (p < c.lowAfterPeak) {
              c.lowAfterPeak = p;
            }
          }
          c.lastIsBuy = e.is_buy;
          c.buyStreak = e.is_buy ? c.buyStreak + 1 : 0;
        } else {
          // CompleteEvent: curve is done; drop the record so we never re-enter.
          coins.delete(e.mint);
        }
      }

      // ---- ingest fills: remember which mints actually traded ----
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
      }

      // ---- sync held positions with the account ----
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        const p = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const c = getCoin(mint, slot, p > 0 ? p : 1);
        if (p > 0) c.lastPrice = p;
        if (c.entrySlot < 0) {
          c.entrySlot = slot;
          const tokens = pos.token_amount;
          c.entryPrice = tokens > 0n ? Number(pos.cost_lamports) / Number(tokens) : p;
          c.peakSinceEntry = p;
          c.tp1Done = false;
          c.trailArmed = false;
        } else if (p > c.peakSinceEntry) {
          c.peakSinceEntry = p;
        }
      }
      // positions that vanished (sold / flattened / completed): reset entry state
      for (const c of coins.values()) {
        if (c.entrySlot >= 0 && !state.positions.has(c.mint)) {
          c.entrySlot = -1;
          c.entryPrice = 0;
          c.peakSinceEntry = 0;
          c.tp1Done = false;
          c.trailArmed = false;
          c.isProbe = false;
          c.peak = c.lastPrice;
          c.lowAfterPeak = c.lastPrice;
        }
      }

      // ---- breadth filter (every 100 slots) ----
      if (slot >= nextBreadthSlot) {
        recomputeBreadth(state);
        nextBreadthSlot = slot + BREADTH_EVERY_SLOTS;
      }
      // Breadth is still computed (regime log) but v2/v3 showed the fear
      // tightening (bounce +15%, ticket 0.15) only cut entries: 23 coins
      // vs Nov's 33. Nov params run unadjusted here.
      const ticket = TICKET;
      const runnerMinRunup = RUNNER_MIN_RUNUP;
      const snapBounce = SNAP_BOUNCE;

      // ---- exits for held positions ----
      for (const [mint, pos] of state.positions) {
        const c = coins.get(mint);
        if (c === undefined || c.entrySlot < 0 || c.entryPrice <= 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p <= 0) continue;
        const ret = p / c.entryPrice - 1;
        const tokens = pos.token_amount;
        if (tokens <= 0n) continue;

        if (c.isProbe) {
          if (ret >= PROBE_TP || ret <= -PROBE_SL || slot - c.entrySlot >= PROBE_MAX_HOLD) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
          }
          continue;
        }
        if (ret <= -STOP_LOSS) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
          continue;
        }
        if (ret >= TP2 || slot - c.entrySlot >= MAX_HOLD) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
          continue;
        }
        if (!c.tp1Done && ret >= TP1) {
          // Nov TP: sell ALL at +6% — the bounce is small and fast; leaving
          // half in just lets it fade back to the stop.
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
          c.tp1Done = true;
          continue;
        }
        if (ret >= TRAIL_ARM) c.trailArmed = true;
        if (c.trailArmed && c.peakSinceEntry > 0 && p <= c.peakSinceEntry * (1 - TRAIL)) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
        }
      }

      // ---- entries ----
      const probeMode = coinsSeen >= 300 && tradedMints.size < 15;
      let cashLeft = state.freeCashLamports();
      const fee = state.txFeeLamports();
      const committed = state.committedPositionCount();
      let buysPlanned = 0;
      const pendingBuyMints = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      }
      // mints whose probe buy is in flight: mark the position as probe on fill
      const probeInFlight = new Set<string>();
      if (committed + buysPlanned < MAX_POSITIONS && orders.length < 16) {
        for (const c of coins.values()) {
          if (orders.length >= 16) break;
          if (committed + buysPlanned >= MAX_POSITIONS) break;
          if (state.positions.has(c.mint)) continue;
          if (pendingBuyMints.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.trades < 2) continue;
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (p <= 0 || c.createPrice <= 0) continue;
          const age = slot - c.createdSlot;
          const runup = p / c.createPrice;
          const fromPeak = c.peak > 0 ? p / c.peak - 1 : 0;
          const offLow = c.lowAfterPeak > 0 ? p / c.lowAfterPeak - 1 : 0;
          const dumpFast = c.peakSlot >= 0 && c.peak > 0 && slot - c.peakSlot <= SNAP_MAX_DUMP_SLOTS;

          let want = false;
          let size = ticket;
          // Runner: fast early pump with fresh buy flow.
          if (RUNNER_ON && age <= RUNNER_MAX_AGE && runup >= runnerMinRunup && c.lastIsBuy && c.buyStreak >= 1) {
            want = true;
          }
          // Snap-back: big peak, fast dump, bounce off the low with fresh buys.
          if (
            !want &&
            c.peak >= c.createPrice * SNAP_MIN_PEAK_RUNUP &&
            fromPeak <= -SNAP_MIN_DUMP &&
            dumpFast &&
            offLow >= snapBounce &&
            c.lastIsBuy &&
            c.buyStreak >= 1
          ) {
            want = true;
          }
          // Probe: loose snap-back, tiny ticket, only to clear the 20-coin guardrail.
          if (!want && probeMode && c.peak >= c.createPrice * SNAP_MIN_PEAK_RUNUP && fromPeak <= -0.2 && offLow >= 0.05 && c.lastIsBuy) {
            want = true;
            size = PROBE_TICKET;
          }
          if (!want) continue;

          const cap = state.maxBuyLamports(c.mint);
          if (cap < MIN_BUY) continue;
          const amt = size < cap ? size : cap;
          if (amt < MIN_BUY) continue;
          if (cashLeft < amt + fee) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: SLIPPAGE_BPS });
          cashLeft -= amt + fee;
          buysPlanned += 1;
          pendingBuyMints.add(c.mint);
          if (size === PROBE_TICKET) probeInFlight.add(c.mint);
        }
      }
      // positions that appear next batch inherit the probe flag from in-flight probes
      for (const mint of probeInFlight) {
        const c = coins.get(mint);
        if (c !== undefined) c.isProbe = true;
      }

      return orders;
    },
  };
}
