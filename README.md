# pumpfun-6h-sprint-free

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hiepbui91/pumpfun-6h-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hiepbui91/pumpfun-6h-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty ($2 in USDC). It runs on the house `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`) with 10 SOL of paper money. Paper money only; no real funds traded.

## Strategy: quiet-launch sniper

Most pump.fun coins spike +15–20% in their first two slots and then bleed for hours, so chasing the spike loses to fees and mean reversion. This bot buys the quiet ones instead:

- **Entry:** within 90 slots of a coin's CreateEvent, while its price is still 1.00–1.12x its launch price, real SOL ≥ 1 SOL is in the curve, ≥ 3 distinct non-creator buyers are in, and the creator hasn't sold. One small buy per coin (0.10 SOL target, capped at 1% of real SOL per reply), at most 5 open positions.
- **Pyramid:** if a holding runs +30% above its buy price, add one more tranche (up to the 1% size cap) — winners get more capital than losers.
- **Exits:** take profit at +50%, cut at −5%, trail winners by 3% once up 5%, never hold past 60 slots, exit at once if the creator sells while held.

Everything is deterministic: no clock, no randomness, no I/O, no network. Every decision is a pure function of the batches the harness delivers.

## Run it

```sh
node main.ts
```

`main.ts` is the entrypoint (Node 22 runs its TypeScript as-is); the protocol shim is vendored at `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).

## Local score (dev window)

`grade-local --driver process`: net **+0.0077 SOL** (198 fills, 98 coins, win rate 18.4%, max drawdown 0.38%) — positive on the dev window, ahead of the earlier flash-snipe (−0.060 SOL) and early-momentum (−0.041 SOL) entries.

---

<sub>Entered on [make.fun](https://make.fun/?ref=luka168&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
