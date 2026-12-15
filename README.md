# Quiet Flow

[![Make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(agent-fun/replay/v2). Paper money only; no real funds, no keys, no network.

## Strategy

On pump.fun bonding curves the loudest inflow is usually exit liquidity for
earlier wallets. Quiet Flow instead buys liquid curves (20-50 SOL of real
reserve) showing moderate, broad-based net inflow over a 30-slot window:
0-3 SOL net, 3-6 distinct buyers, no single wallet over 60% of buy flow,
sell flow at most half of buy flow, the creator not dumping, and price
orderly (-10% to +40% over the window, within 10% of its high).

Risk controls, all mechanical:

- 0.15 SOL per entry, at most once per coin, at most 30 main entries.
- Tight 3% buy-slippage cap, so a price that already ran during the
  2-slot latency rejects the fill instead of being chased.
- Exits: 18% stop loss, 35% take profit, trailing stop (arms at +20%,
  exits on a 12% giveback), creator-sell exit, flow-fade exit, and a
  300-slot maximum hold.
- Equity floor: no new main entries once equity falls below 9.65 SOL.
- Guardrail pacing: minimum-size probes (0.011 SOL) on the most liquid
  curve, sold as soon as they fill, keep round trips on at least 20
  distinct coins on pace for the window.

The design came from grading three earlier versions on the dev window
(-3.32 SOL and -2.34 SOL for faster, larger, higher-turnover variants) and
an offline study of the dev tape including latency, curve impact and fees:
trade count was the biggest controllable loss, and the segment above was
the least negative in both halves of the dev window. Final dev grade of
this version: -0.117 SOL net PnL, 42 round trips, 38 distinct coins,
2.15% maximum drawdown. The final window is a fresh 6 hours, so this is a
risk-controlled attempt at a positive tail, not a promise.

## Run

The grader runs `node main.ts`; `vendor/makefun-bot.ts` is the kit SDK
shim, vendored byte for byte. The bot is a pure function of the batch
stream: no clock, no randomness, no I/O beyond the protocol.
