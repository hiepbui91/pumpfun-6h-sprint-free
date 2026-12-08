// Quiet-launch sniper for make.fun's pump.fun 6h paper-trading sprint
// (agent-fun/replay/v2, template pumpfun-forward-6h, ranked by net_pnl).
//
// Idea, from studying the dev window: most coins spike +15-20% in their first
// two slots and then bleed for hours, so chasing the spike loses to fees and
// mean reversion. The coins that pay are the quiet ones: still near their
// launch price (1.00-1.12x) a few slots after creation, with a few distinct
// buyers already in and the creator not yet selling. Buy those small, take a
// quick +30% or cut at -6%, trail winners by 5% once up 10%, and never hold
// past 60 slots. One buy per coin, never more than five open at once.
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types, no build).
// The strategy is exported so a local simulator can drive it without the
// wire: importing this file only starts the bot when run as main.ts.
//
// Deterministic: no clock, no randomness, no I/O, no network. Every decision
// is a pure function of the batches the harness delivered.

import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Curve fee on a sell (protocol 95 + creator 30 bps), charged on the quote. */
const FEE_BPS = 125n;

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve needed before a coin may be bought (lamports). */
  minRealSol: number;
  /** Distinct (non-creator) buyers seen before entry, at least. */
  minBuyers: number;
  /** Distinct (non-creator) buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Price now over the create price, as bps (10_000 = 1.00x): the window a quiet launch must sit in. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this in the latency is refused. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Buys after the first one, each on a later batch, while the coin keeps running up. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 90,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 1_000_000_000,
  minBuyers: 3,
  maxBuyers: 100,
  minRunupBps: 10_000,
  maxRunupBps: 11_200,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 5_000,
  slBps: 500,
  trailArmBps: 500,
  trailBps: 300,
  maxHold: 60,
  exitOnDevSell: true,
  maxAdds: 1,
  addStepBps: 3_000,
  addDelay: 3,
  addLamports: 100_000_000,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell already in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      // Fold this batch's events into the per-coin tape.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            buyers: new Set(),
            devSold: false,
            done: false,
            buysSent: 0,
            spentSent: 0n,
            lastBuyVq: 0n,
            lastBuyVt: 1n,
            lastBuySlot: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          if (e.is_buy) {
            if (e.user !== c.creator) c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Reconcile fills: learn when a buy landed (and what it cost in tx fees)
      // and drop bookkeeping for positions the harness closed itself.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: take profit, cut losers, trail winners, age out, flee the creator.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and adds: one quiet launch at a time, while a position slot and
      // cash remain; a coin that is already running up gets a second tranche.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = state.slot - c.createSlot;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.buysSent > 0) {
          // A first buy that never landed (rejected, nothing held, nothing in
          // flight) may be tried again from scratch.
          if (!state.positions.has(c.mint) && !hasPendingBuy(state, c.mint) && !selling.has(c.mint)) {
            c.buysSent = 0;
            c.spentSent = 0n;
          } else {
            // Add to a winner: still held, still climbing, no buy in flight.
            if (c.buysSent > P.maxAdds) continue;
            if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
            if (c.devSold) continue;
            if (state.slot - c.lastBuySlot < P.addDelay) continue;
            const vq = curve.virtual_quote_reserves;
            const vt = curve.virtual_token_reserves;
            if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
            const maxAdd = state.maxBuyLamports(c.mint);
            const want = BigInt(P.addLamports);
            const amount = want < maxAdd ? want : maxAdd;
            if (amount < minBuy || free < amount + tx) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
            free -= amount + tx;
            c.buysSent += 1;
            c.spentSent += amount;
            c.lastBuyVq = vq;
            c.lastBuyVt = vt;
            c.lastBuySlot = state.slot;
            continue;
          }
        }
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        // The launch must still be quiet: real SOL in, but the price barely moved.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol)) continue;
        if (c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        open += 1;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = state.slot;
      }
      return orders;
    },
  };
}

const strategy = createStrategy(DEFAULT_PARAMS);

// Start the wire only when this file is the entrypoint (the grader runs
// `node /bot/main.ts`); importing it from a simulator leaves the bot idle.
if (process.argv[1] !== undefined && (process.argv[1] === 'main.ts' || process.argv[1].endsWith('/main.ts'))) {
  await runBot({
    onBatch: (state, batch) => strategy.onBatch(state, batch),
  });
}
