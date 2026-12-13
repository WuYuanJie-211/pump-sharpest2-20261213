# Sharpest Sprint Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WuYuanJie-211/pump-sharpest2-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WuYuanJie-211/pump-sharpest2-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A pump.fun paper-trading bot for the make.fun replay sprint. It watches for
curves where demand is already proven on the tape — many distinct buyers,
accelerating net SOL inflow, price laddering up near its recent high — but it
does not buy the trigger print: a trigger only registers a candidate, and the
probe goes in 30 slots later if price and flow still hold, which truncates
the left tail of buying local tops. Winners are scaled up a ladder of
cumulative cost targets (each add capped by the per-reply size cap and
re-fired until filled); exits are a fee-adjusted hard stop, a fast
flow-decay exit (leave when the bid dies, before price follows), a trailing
stop that widens for big winners, partial profit-taking near 2x and 3.4x,
creator-dump and staleness exits, and a hold-time cap. At most two entries
per coin with a cooldown between them. A tiny filler lane runs small round
trips early so the 20-coin guardrail is met even in a quiet window. Fully
deterministic: no clock, no randomness, no network.

Dev-window result (local grader, process driver): net PnL +0.20 SOL on the
published dev window, max drawdown about 1%, guardrails met.

Run by the grader as `node main.ts` (Node 22.18+). The SDK shim in
`vendor/makefun-bot.ts` is the kit's own file, vendored byte for byte.
