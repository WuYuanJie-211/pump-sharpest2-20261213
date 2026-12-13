# Sharpest Sprint Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WuYuanJie-211/pump-sharpest2-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/WuYuanJie-211/pump-sharpest2-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A pump.fun paper-trading bot for the make.fun replay sprint. It buys only
curves where demand is already proven on the tape — many distinct buyers,
net SOL inflow, price laddering up near its recent high — starts with a small
probe, pyramids only into strength, and exits fast on a hard stop, a trailing
stop, flow decay, creator dumping, staleness, or a hold-time cap. A tiny
filler lane runs small round trips early so the 20-coin guardrail is met even
in a quiet window. Fully deterministic: no clock, no randomness, no network.

Run by the grader as `node main.ts` (Node 22.18+). The SDK shim in
`vendor/makefun-bot.ts` is the kit's own file, vendored byte for byte.
