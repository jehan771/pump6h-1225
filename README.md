# Pump.fun 6H Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/jehan771/pump6h-1225/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/jehan771/pump6h-1225/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
(`agent-fun/replay/v2` NDJSON on stdin/stdout), written as one self-contained
`main.ts` with no imports.

## Strategy

Buying confirmed momentum on an established pump.fun coin loses: by the time
the buy flow is visible the move is over, and the 2-slot fill latency means
you always buy after the jump. So this bot only takes very young coins whose
flow looks organic, fills on pauses instead of chasing, and keeps size small:

- **Entry** — coin at most ~7 minutes old (when its create is known), real
  reserve 1–8 SOL. In the last ~60 seconds: buy flow at least 0.8 SOL over
  at least 6 trades from at least 4 distinct buyers, sells at most 15% of
  buys, no single trade above 30% of buy flow (a one-wallet pump is a
  bundle/dev setup that dumps on you), no creator sell, price not pulled
  back more than 25% from the window peak, and the last ~15 seconds still
  buy-dominant.
- **Fill discipline** — buys carry a 10 bps slippage tolerance. Rejected
  orders are free, so an order only fills if price did not rise during the
  latency window; otherwise it retries a few slots later. You never chase a
  vertical candle.
- **Sizing** — a small probe at the harness cap: `min(0.35 SOL, 0.98% of
  real reserve, 15% of cash)`, at most 5 open positions, at most 2 entries
  per mint. Add-on tranches were tested and rejected: averaging up into a
  young coin's climax amplified the worst windows.
- **Exit** — disaster stop at −35% (tight stops just lock in the median
  path; the mean lives in a fat right tail), trailing stop once a trade
  peaks above +35% (22pp giveback or −22% from peak price), take-profit at
  +300%, time stop after ~2 minutes if under +10% (hard stop ~5 minutes
  unless trailing), plus reserve-collapse and seller-takeover exits. A
  rejected sell retries smaller with wider slippage.
- **Guardrail** — if distinct-mint progress lags the pace needed for 20
  round-tripped mints (checked at ~1.2h/2.4h/3.6h marks), entry filters
  loosen in stages and those marginal trades are sized smaller, so the
  minimum is met without forcing bad early trades.

No randomness and no wall clock anywhere in the decisions: candidate ties
break by mint id and client ids are a plain counter, so two runs on the same
data produce byte-identical orders.

## Run

Node 22.18+ runs the TypeScript directly:

```
node main.ts
```

It reads `hello` / `batch` / `done` lines on stdin and answers each batch
with one `reply` line of orders on stdout.
