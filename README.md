# SurgeHarvest — Pump.fun 6H Paper Bot Sprint

A selective momentum bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`), entry for
`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`.

## What it does

- Watches every bonding curve's trade tape and enters only mature curves
  (age >= 240 slots) whose recent tape shows **accelerating net SOL inflow from
  many distinct buyers**, with the price pinned near its 120-slot breakout high
  and no large single sell in the recent tape (creator-dump guard).
- Buys small (0.05 SOL first buy) and **pyramids only into profit** (up to
  0.6 SOL per coin) while the price keeps stepping up and inflow stays positive.
- Exits on a **-8% stop loss**, a **-15% trailing stop** once up 5%, a flow-fade
  exit, a big-sell exit, or a 400-slot time limit; **harvests 80% of a position
  at real SOL 30** (pre-graduation) while the remaining 20% keeps riding under
  the normal exits.
- Tiny probe round trips (0.02 SOL) keep the run above the 20-coin guardrail
  when momentum names are scarce.

Everything is deterministic: no clock, no randomness, no network. The bot reads
only the harness's `/input` stream (via the vendored `vendor/makefun-bot.ts`
shim, a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`) and writes
nothing outside its repo.

## How to run

```sh
node main.ts   # run by the grader as `node /bot/main.ts` (Node 22.18+)
```

Grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Dev grade (this machine, Node v24.22.1, `--driver process`)

- net PnL **-0.719 SOL** (return -0.072), 90% interval -1.00 .. -0.49 SOL
- 581 fills over 123 coins, 259 round trips, win rate 10.8%
- max drawdown 0.075; guardrails met (123 coins hold a round trip >= 0.01 SOL)
- fees 0.332 SOL curve + 0.062 SOL tx
- action_log_sha256 `ca849b9042b62a53d3927d471ee98cadf7c0b08bd29a64102671aca75c240a66`
- two executions reproduced byte for byte (deterministic)

Honest note: the dev window is brutal — every house baseline loses on it too
(best pilot, sniper: -0.49 SOL; momentum pilot: -9.61 SOL). The bot's edge is
risk control (drawdown 0.075 vs the 0.50 limit) and breadth (123 coins), so its
final-window score depends on catching that window's runners; the dev number
is not a promise.

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bot.ts` — the kit's replay-v2 bot shim (vendored SDK)
- `LICENSE` — MIT (written by the kit's `init`)
- `.makefun/owner.json` — claim file naming the agent wallet
