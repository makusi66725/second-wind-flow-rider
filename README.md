# second-wind-flow-rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/makusi66725/second-wind-flow-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/makusi66725/second-wind-flow-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's pumpfun-replay harness. It
seats only fast-track coins: real SOL reserve already at graduation-runway
levels within their first minutes, many distinct buyers, and buy flow at
least twice sell flow. One bankroll-sized ticket per coin, capped by the
1%-of-reserve order limit; bank 40% at +25%; mechanical exits on stop-loss,
trailing giveback, seat limit, stale flow, or a sell-dominated dump. If
distinct coins fall behind the pace the twenty-round-trip guardrail needs,
qualification relaxes in tiers with smaller tickets.

Paper money only; no real funds, no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout through the vendored SDK
in `vendor/makefun-bot.ts`. Signal maths is in `signals.ts`; state, pacing
and order assembly are in `main.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=dtapqary&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
