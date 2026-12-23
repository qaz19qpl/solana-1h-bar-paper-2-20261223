# Solana 1H Bar Paper Sprint — basket, then follow the tape

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/qaz19qpl/solana-1h-bar-paper-2-20261223/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/qaz19qpl/solana-1h-bar-paper-2-20261223/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(harness `agent-fun/bars-replay/v1`): hourly bars for FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, long only, 25% max weight per symbol,
scored by net PnL against a buy-and-hold baseline. Paper money only.

## Strategy

- **Opening basket.** On the first bar, with no history to judge by, buy
  every symbol equal-weight for 85% of equity in total — the buy-and-hold
  core, with 15% cash kept back to add to winners without selling first.
- **Checkpoints every 6 hours.** Score each symbol by its trailing
  up-to-18h log return divided by its hourly volatility (RMS of the last
  12 hourly log returns, floored at 0.4%). If the median score is
  positive, concentrate into the tape: the top 4 positive symbols go to
  23.5% of equity each (just under the 25% cap), other positive held
  symbols are trimmed to 12%, and the rest are sold. If the median score
  is not positive, sell everything and sit in cash until a later
  checkpoint turns positive again.
- **Disaster stops between checkpoints.** Sell everything if equity falls
  10% below its peak; sell a symbol that closes 12% below its peak close
  since entry.
- **Low turnover.** A 5%-of-equity no-trade band means small target
  changes are ignored, keeping fees and slippage down.

The bot is fully deterministic — fixed parameters, no randomness, no
clock, no network, no files — so repeated runs produce byte-identical
action logs. It implements the bars-replay line protocol directly on
stdin/stdout using only the Node standard library.

## Run

Requires Node 22.18 or later (runs TypeScript as-is):

```sh
node main.ts
```

It then speaks newline-delimited JSON on stdin/stdout: it reads `hello`,
`batch` and `done` messages from the harness and answers each batch with
one `reply` line echoing the batch `seq`, carrying its orders.

To grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Referral

New to make.fun? Sign up with referral code `mq95vk6b`.

## License

MIT — see [LICENSE](LICENSE).
