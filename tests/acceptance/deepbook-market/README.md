# SuiForge vs real DeepBook — market / swap / DEEP fee / self-match (benign)

By SuiZero. Locally forked mainnet state; exact state/execution at the pin,
not network/time/randomness/economics.

Pin: checkpoint 355362744, epoch 1340, 2026-12-13T02:38:41.025Z (GraphQL;
fork status matched). Book at run (DeepBook indexer): best bid 0.58396 /
best ask 0.58448; maker price 584200 (0.5842, tick 100) inside spread.
Package v9 `0xbca0cefe…51fe8`, SUI_USDC pool `0xe05dafb5…e4407`,
DEEP_SUI pool `0xb663828d…fc22`, DEEP
`0xdeeb7a46…c270::deep::DEEP` (6 dp) — GraphQL/indexer-verified.
Entrypoint signatures GraphQL-verified (`pool::place_market_order`,
`swap_exact_quote_for_base`, `swap_exact_base_for_quote`,
`add_deep_price_point`).

Result: PASS, 20 asserts, YELLOW stamp (setup whale deals ×7, manufactured
sender consent; pin was fresh — stamp reason wording says freshness not
supplied because the script's `computeStamp` opts shape does not carry it).

Exact results (full output: proof-output.txt):
- DEEP acquired on fork: `swap_exact_quote_for_base` DEEP_SUI, 1 SUI in →
  60,000,000 DEEP units (60 DEEP) out, quote consumed 988,800,000 MIST
  (price 0.01648 SUI/DEEP), taker fee 0. `add_deep_price_point` then
  emitted PriceAdded for SUI_USDC.
- Market order + DEEP fee: maker ask 2 SUI @584200 rested; taker
  `place_market_order` bid 1 SUI, pay_with_deep=true → one OrderFilled
  @584200, base 1,000,000,000, quote 584,200, maker_fee 0,
  taker_fee 12,329 DEEP units, taker_fee_is_deep=true. BM exact:
  maker SUI 2,000,000,000 / USDC 584,200; taker SUI 1,000,000,000 /
  USDC 1,415,800 (=2,000,000−584,200, no quote fee) /
  DEEP 9,987,671 (=10,000,000−12,329). Same price/qty in quote fee
  (self-match fill below) cost 146 micro-USDC; 12,329 DEEP units at the
  acquired DEEP price ≈119 micro-USDC value — DEEP payment is cheaper
  than the penalised quote fee (measured ratio ≈1.23×; exact penalty
  parameter not asserted).
- Self-match, same BalanceManager, ask 1 SUI @584200 then crossing bid:
  option 0 (allowed): filled against itself, maker BM == taker BM,
  taker fee 146 quote. Option 1: crossing bid aborted, MoveAbort code 8
  in `order_info::match_maker` (digest EdixT3fA…); maker order survived
  and was canceled in cleanup. Option 2: maker order canceled
  (OrderCanceled client 3020, 1 SUI), no fill, taker bid rested and was
  canceled in cleanup. Self BM final exact SUI 4,000,000,000 /
  USDC 2,999,854 (deposited 4 SUI / 3 USDC; −146 fee).
- Swap vs real book: `swap_exact_quote_for_base` 600,000 micro-USDC,
  zero DEEP coin → filled 1 SUI @584480 vs real maker, quote 584,480,
  taker fee 146 quote, USDC spent exact 584,626, leftover returned.
  `swap_exact_base_for_quote` with exactly 1 SUI returned unfilled
  (no events, only gas; probe pin 355365018, min_out 1 and 500,000) —
  at/below effective min-size after lot/fee handling; with 2 SUI
  (probe pin 355365298) filled 1.9 SUI @583310, USDC out exact
  1,108,289, 0.1 SUI base leftover returned. See swap-probe-output.txt.

Run: fresh data dir, `PIN=355362744 PIN_TS=2026-12-13T02:38:41.025Z
PRICE=584200 node deepbook-market.mjs` with `suiforge` + `@mysten/sui`
installed and engine available. Re-pinning requires re-deriving an
inside-spread PRICE from the book at the new pin. Note: seeding the pool
inner versioned objects fails seed-integrity; seed pool objects only.
`selectCoinObjects(fork, …)`, not `fork.client` (0.1.5 guard).
