# Strategy — Laggard Dip-Buy with Regime Trailing Stops

## Market and score

The bot trades ETH, SOL and RAY quoted in BTC over 288 fifteen-minute steps, starting from 1 BTC.
Score = final BTC × (1 − worst drawdown), so the strategy optimizes both legs: capture relative-strength
rallies while keeping the equity path shallow. Fees are 0.3% per side, which kills churn (a 15-minute
move is ~0.3–0.45% SD), so the bot trades rarely and holds through trends.

## Signals (per asset, causal, from closes only)

- **Dip z-score**: (mean of last 32 closes − close) / SD of last 32 closes. A dip is z ≥ 1.4.
- **Breakout**: close at the 32-candle high (within 0.1%) and above the 96-candle EMA.
- **Regime**: slope of the 96-candle EMA over 32 steps plus price vs that EMA → up / chop / down.
- **Laggard gate**: an entry is taken only when the asset's 96-candle return is the lowest of the
  three assets — buy the laggard's dip (relative mean reversion), not the leader's extension.
  Other assets' returns use their latest received candle, so the gate is causal per line.

## Entries

- One position at a time. Size 60% of total holdings on a dip or breakout.
- **Add**: +40% once the position confirms (+1% above the entry reference close, or a new 32-candle
  high), if the BTC balance covers it.
- **Downtrend**: only deep dips (z ≥ 2.5), 30% size, at most 3 such trades in the window.
- No entries in the first 12 steps (signal warmup) or after step 276 (no time to earn the fee back).
- After two consecutive losing exits: 32-step cooldown for that asset and the dip requirement rises
  to z ≥ 2.0.

## Exits

- **Trailing stop** from the peak close since entry: 5% in an uptrend, 4% in chop, 2.2% in a
  downtrend. Wide enough to ride a rally, tight enough to cap the drawdown leg of the score.
- **Downtrend bounce exit**: in a downtrend, sell when the z-score returns to the mean (z ≤ 0)
  with a profit — take the bounce, do not hold into the trend.
- Positions still open at the end are sold by the replay at the latest close.

## Accounting

The bot mirrors the replay's ledger in exact integers (pBTC): it computes each order's spend as
floor(E × pct / 100) from its own books, resolves fills at the next candle's open when that candle
is exactly one step later (otherwise the order was rejected), and never buys while an order is
unresolved — so at every buy decision its books equal the replay's. Deterministic: no randomness,
no wall clock, no network, no files read.

## Validation

Parameters were selected on the practice window (1–4 Dec 2026) and stress-checked on a mirrored
(downtrend) window, day-rotated windows, and return-block bootstraps, preferring a stable parameter
neighbourhood over the single best practice score. Practice result: score 1.0643 (final BTC 1.0839,
worst drawdown 1.81%, 2 trades); mirrored downtrend stress: 0.9667. The shipped bot was re-graded
locally with the kit grader (two executions, byte-identical action logs; practice score
1064301528412 pBTC, 0 rejected orders), and a named-constants refactor of the entrypoint was
verified to reproduce that score exactly before submission.
