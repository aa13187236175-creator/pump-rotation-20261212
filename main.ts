// Fast-rotation paper bot for the pump.fun replay.
//
// Trades smaller and leaves sooner than a momentum holder: many short
// round trips across many coins, banking modest pops and cutting
// losers quickly. Deterministic: decisions only from batch data.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const STAKE = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL per coin, sized to survive fees
const MIN_REAL_SOL = (LAMPORTS_PER_SOL * 7n) / 10n; // 0.7 SOL real reserve
const MIN_BUYERS = 4;
const TAKE_PROFIT_BPS = 14_500n; // sell at 1.45x cost
const STOP_LOSS_BPS = 7_000n; // sell at 0.70x cost
const MAX_HOLD_SLOTS = 2_000; // roughly thirteen minutes of slots
const SLIPPAGE_BPS = 3_000;

interface Flow {
  buyers: Set<string>;
  sells: number;
  done: boolean;
}

const flow = new Map<string, Flow>();
const enteredAt = new Map<string, number>();
const exited = new Set<string>();

function flowFor(mint: string): Flow {
  let f = flow.get(mint);
  if (!f) {
    f = { buyers: new Set(), sells: 0, done: false };
    flow.set(mint, f);
  }
  return f;
}

function spotValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (tokens * vq * 92n) / (vt * 100n);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') flowFor(e.mint);
      if (e.event === 'TradeEvent') {
        const f = flowFor(e.mint);
        if (e.is_buy) f.buyers.add(e.user);
        else f.sells += 1;
      }
    }

    for (const [mint, holding] of state.positions) {
      if (exited.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = spotValue(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const held = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      const target = value * 10_000n >= holding.cost_lamports * TAKE_PROFIT_BPS;
      const cut = value * 10_000n <= holding.cost_lamports * STOP_LOSS_BPS;
      if ((target || cut || held >= MAX_HOLD_SLOTS) && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        exited.add(mint);
        slots += 1;
      }
    }

    for (const [mint, f] of flow) {
      if (f.done || exited.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        f.done = true;
        continue;
      }
      if (f.buyers.size < MIN_BUYERS) continue;
      if (f.sells > f.buyers.size) {
        f.done = true; // distribution beats accumulation: pass
        continue;
      }
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < LAMPORTS_PER_SOL / 100n) continue;
      f.done = true;
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      enteredAt.set(mint, batch.slot);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
