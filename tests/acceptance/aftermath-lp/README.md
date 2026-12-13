# SuiForge vs real Aftermath — LP / multi-asset / stable (benign)

By SuiZero. Locally forked mainnet state; exact state/execution at the pin,
not network/time/randomness/economics.

Pin: checkpoint 355364529, epoch 1340, 2026-12-13T02:45:56.070Z (GraphQL;
fork status matched). AMM package v6 `0xe52057ba…9cf`. Pools identified
from live SwapEventV2 stream + GraphQL object reads (never guessed):
SUI/USDC `0xb0cc4ce9…e181` (20/80, flatness 0), Algorithm
`0x3c1c6547…ac4` (4 assets SUI/USDSUI/XAUM/ALGORITHM, flatness 0),
USD (Wormhole) Stables `0x41ef59cc…ca` (5 stablecoins, weights 20×5,
flatness 1,000,000,000,000,000,000 = stable invariant, fees_swap_in
0.01%), SUI/wUSDC `0xfe25614a…607`. Shared registry/fee-vault/treasury/
insurance/referral as in the Wave 11 Aftermath proof. Entrypoints
GraphQL-verified (`deposit::deposit_2_coins_direct`,
`withdraw::all_coin_withdraw_2_coins`, `swap::swap_exact_in`).

Result: PASS, 11 asserts, YELLOW stamp (setup whale deals ×2, manufactured
sender consent; pin was fresh — stamp reason wording says freshness not
supplied because the script's `computeStamp` opts shape does not carry it).

Exact results (full output: proof-output.txt):
- LP deposit: `deposit_2_coins_direct` 0.5 SUI + 1,166,000 micro-USDC
  into SUI/USDC → LP minted exact 838,748,952. DepositEventV2 amounts
  net of 0.05% protocol fee: 499,750,000 MIST / 1,165,419 micro-USDC;
  reserves after 20,649,341,023,722 / 48,161,783,447. Pool
  fees_deposit = 0; protocol fee split visible in balanceChanges.
- LP withdraw: `all_coin_withdraw_2_coins` burning exact half
  419,374,476 LP → WithdrawEventV2 out 249,844,114 MIST /
  582,727 micro-USDC, reserves after 20,649,091,179,608 /
  48,161,200,720; wallet USDC delta exact 582,437 (protocol fee),
  LP remaining exact 419,374,476. Note: `withdraw_2_coins_direct`
  with zero vectors aborts (primitive runtime error in
  geometric_mean_calculations::calc_withdraw_flp_amounts_out; empty
  vectors abort code 33 assert_equal) — its vectors are amounts, not
  min-outs; all_coin variant is the proportional path.
- Multi-asset swap: Algorithm 4-asset pool, 0.1 SUI → 57,464
  micro-USDSUI exact; event amountsIn 99,950,000 (0.05% protocol fee),
  reserves after [10,519,081,342, 6,240,432, 1,785,763, 35,870,550,477]
  (all 4 reserves in event).
- Stable swap: acquired wUSDC on fork (1 SUI → 583,270 micro-wUSDC via
  SUI/wUSDC pool), then USD (Wormhole) Stables wUSDC→wUSDT:
  291,635 in, event amountsIn 291,491 (protocol fee 144), out exact
  291,619 micro-wUSDT — net −16 micro (≈0.0055%: 0.01% pool fee +
  protocol fee, stable curve near 1:1), reserves after
  [3,120,576,778, 312,669,788,559, 3,124,236,841, 3,125,296,477,
  3,403,999,185].

Run: fresh data dir, `PIN=355364529 PIN_TS=2026-12-13T02:45:56.070Z
node aftermath-lp.mjs` with `suiforge` + `@mysten/sui` installed and
engine available.
