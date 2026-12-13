# SuiForge vs real Suilend — interest accrual + liquidation/borrow boundary

By SuiZero. Locally forked Sui mainnet state; exact state/execution, not
time/economics. One combined run at pin 355365715 (epoch 1340) proves
both legs below; the boundary leg is pre-warp, the interest leg warps
30d, so the combined run stamps RED (mid-exploit warp), never GREEN.

## Boundary leg (pre-warp)
Deposit 5 SUI (reserve0 open_ltv 70%, close_ltv 75% on-chain),
binary-search USDC borrow: lastSafe 2,033,202 / firstAbort 2,039,062
(abort 1 obligation::borrow), width 5,860. Implied SUI $0.5809 at 70%
LTV. Liquidate healthy max-LTV position: abort 0 obligation::liquidate.
Liquidation execution itself: see ../suilend-liquidation-replay/.

## Interest leg (30d warp, RED)
Borrow 1,000,000 USDC vs 5 SUI; buffer swap; warp 30d;
compound_interest reserve0+7 SUCCESS (permissionless, no oracle arg,
InterestUpdateEvent); refresh after warp abort 4
reserve::unwrap_spot_price (stale, expected); repay whole coin SUCCESS:
debt paid 1,004,877, interest 4,877 (0.4877%/30d, ~5.93% APR simple).
Rate model from on-chain reserve7 config
(suilend-reserve-config-extract.json, trimmed from the live
lending-market read): utils [0,93,97,100]%, APRs
[400,700,1500,15000]bps, utilization ~59.5% => interpolated ~592bps
borrow APR — matches measured within pin-time drift/compounding.
Withdraw+redeem all cTokens: +5,005,033,980 MIST incl. gas vs 5 SUI
deposited (supply interest >5,033,980 MIST net of gas).

Run: PIN=<fresh> DATA_DIR=.data-x node suilend-interest-boundary.mjs
(with suiforge + @mysten/sui installed, SUIFORGE_ENGINE set or engine
discoverable; pins age out — address enumeration ~1.0-1.1h, see
docs/limitations.md §17).
