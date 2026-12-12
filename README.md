# Pump.fun 6h Paper Sprint — snap-back bot

Entry for `u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`
(Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins).

- `main.ts` — entry point, runs `node /bot/main.ts` (Node 22, no deps).
- `strategy.ts` — snap-back swing strategy on the pumpfun-replay/v2 harness:
  buy the bounce after a fast dump (peak +50% vs create, dump -35% within
  25 slots, bounce +10% off the low with fresh buy flow), 0.2 SOL per coin,
  exit fast (TP +6% all, stop -12%, 5% trailing armed at +5%, max hold 90
  slots). Price-only regime filter from market breadth; no network, no clock,
  no randomness — fully deterministic.
- `vendor/makefun-bot.ts` — the kit's official SDK shim, byte-identical.

Dev grade (kit's frozen dev dataset b661ceee…, `grade-local --driver process`):
net PnL **-0.011 SOL**, 2x-fee -0.036 SOL, 42 round trips, 23 coins,
23 rejected, max drawdown 0.4%, 90% interval [-0.073, +0.078] SOL.
Essentially break-even on dev; the bar for paid rank 8 is about +30 SOL,
so this is a lottery ticket, not a measured edge. Submitted on the user's
explicit order ("Dua-duanya", 12 Dec 2026) with honest odds and $0 spent.
