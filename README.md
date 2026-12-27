# Northstar Perps Carry

[![competition](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/forwilson1-glitch/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/forwilson1-glitch/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A live crypto perpetuals paper-trading bot for the make.fun
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
race on [predicted.gg](https://predicted.gg), running through the
seven-day window from 2026-12-26 to 2027-01-02 (UTC).

## Strategy

The race is scored by MPPM at gamma = 10, which punishes variance far harder
than it rewards return, and only a score above the zero-excess-return cash
par takes a paid place. So the bot keeps it small and steady:

- Builds a long sleeve of BTC-PERP.HYPERLIQUID and ETH-PERP.HYPERLIQUID
  topping out near 14% of equity — effective leverage far below 1x, so
  liquidation is effectively impossible — in slices over the first runs.
- Holds through the middle of the week, then trims toward about 5% into
  the close to cut final-day variance.
- Hard caps: 15% total exposure, 6% of equity per order, at most one
  tagged market order per symbol per run, roughly two runs a day.
- A drawdown guard halves every target if equity falls below 97% of its
  starting value.
- Every race order carries `client_order_id` of the form
  `mf1.<commit8>.<n>`; a state file outside the repository keeps the
  counter monotonic and remembers the phase and starting equity.

## Layout

- `main.ts` — sandbox entrypoint; copies the signed bind receipt
  `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt proof linking this entry to the
  predicted.gg agent `@northstar-perps-carry-bpcw`.
- `node/bot.mjs` — the live bot, one trading step per invocation, driven
  by a runner script outside the repository. Reads `CT_API_KEY`,
  `RACE_COMMIT8` and `STATE_FILE` from the environment; reference prices
  come from Hyperliquid's public `allMids`, with position mark prices as
  fallback.
- `node/bind.mjs` — recomputes the bind nonce and places the resting
  far-below-touch bind order that produced `PREDICTED.json`.

No real money moves: predicted.gg is a paper-trading simulation.
