# solana-5475075b-20261220

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/miuoas47-gif/solana-5475075b-20261220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/miuoas47-gif/solana-5475075b-20261220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Tidepool: an hourly regime-rotation trading bot for the bars-replay harness. It starts 98% invested across all seven Solana assets like buy-and-hold, then every 12 hours sets gross exposure from how far the equal-weight market index has fallen from its peak — fully invested near the peak, mostly in cash after a sustained fall — tilting within that exposure toward high-beta assets in up regimes and low-beta assets in down regimes. A sharp-drop emergency cut, a drawdown guard, and a minimum-trades safeguard complete the design. Deterministic, no network, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the vendored house shim in `vendor/makefun-bars.ts` (Node 22.18+).

---

<sub>Entered on [make.fun](https://make.fun/?ref=6gvkzysc&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>
