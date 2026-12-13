# SuiForge vs real Cetus CLMM — LP fee/reward accrual proof (fence closure)

By SuiZero. Locally forked Sui mainnet state: exact state/execution at a
fresh pinned checkpoint — not exact network, time, randomness or
economics. Only mainnet can stamp GREEN.

Closes the `cetus-lp` fence: *"fee/reward accrual over time or after swaps
not proven (collected 0 by construction — no warp, no intervening
swap)"*. Here an in-range position accrues **non-zero fees from
intervening swaps** and **non-zero CETUS + SUI rewards over a warped
day**, and every collected amount is verified **exactly** against the
pool's fee/reward-growth accounting read on the fork (Pool
`fee_growth_global_a/b`, rewarder `growth_global`, and the position's
`PositionInfo` `fee_growth_inside_*`/`fee_owned_*` and
`PositionReward` `growth_inside`/`amount_owned` snapshots, read as the
linked-table dynamic field under the pool's positions table).

Run (repo root): `npm install --ignore-scripts && npm run build &&
node bin/suiforge engine pull &&
node tests/acceptance/cetus-lp-fees/cetus-lp-fees-proof.mjs`
The script discovers live state via Sui GraphQL and pins the then-latest
checkpoint itself (fresh pin, object-ID seeding), so a rerun records a
new pin/numbers; `proof-output.txt` + `results.json` are the recorded
run below. **58/58 checks passed**, exit 0, `node --check` clean.

## Pin & IDs (GraphQL-verified live at run start, 2026-12-13)
- Checkpoint **355373125**, epoch **1340**, 2026-12-13T03:20:50.596Z.
  Fork status read back `forkedAtCheckpoint: 355373125` (exact pin).
- Pool `0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105`
  = `Pool<USDC,SUI>` (version 1141475640 at pin, tick bits 74467,
  tick_spacing 60, fee_rate 2500, is_pause false,
  liquidity 16259222684928791, sqrt_price 763619765815508441420,
  fee_growth_global_a 239638131863967053,
  fee_growth_global_b 113729813349300704963). Pool BCS is parsed on the
  fork every step (field order GraphQL-verified incl. `SkipList`/
  `OptionU64`/`Random{seed:u64}`/`LinkedTable` datatypes) and matched
  the live GraphQL read at the pin.
- GlobalConfig `0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f`
  (protocol_fee_rate 2000, package_version 16),
  RewarderGlobalVault `0xce7bceef26d3ad1f6d9b6f13a953f053e6ed3ca77907516481ce99ae8e588f2b`,
  CLMM package v16 `0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd`.
  Signatures for `pool::{open_position, add_liquidity,
  add_liquidity_pay_amount, repay_add_liquidity, flash_swap,
  repay_flash_swap, collect_fee, collect_reward, remove_liquidity,
  close_position}` re-verified via GraphQL in-script (10/10).
- **Object-ID seeding only** (no `seedAddresses`): pool, config, vault,
  clock `0x6`, and the whale's SUI coin object
  `0xe23cb811a57098f0cb26315c71cd21cc3e4d3edb43a35ca018325cfa33a8bc69`
  (15,213,519,933,887 MIST, discovered live; whale
  `0x4eee676f84c12c493d0bb0c5156858d5a55b2f4c4484a27d8ab9e732447ce003`,
  the cetus-lp USDC whale, now SUI-rich). Both setup deals drew from
  that seeded coin object — address seeding was not needed.
- Active rewarders read live from the pool (both emitting):
  CETUS `emissions_per_second 427007964669202583703703704`,
  SUI `emissions_per_second 372991457138548456865185186`
  (Q64-scaled token units/sec), `last_updated_time` at pin 1797131947.

## Flow (manufactured capital + manufactured flow, labelled)
LP `0x68ecaef00d04109b10e24904df12513851283af9bc34eb1c579243b9a881699e`
dealt 800 SUI, trader `0x0e0e3d64331dbfc225e31eaeefef14fd93f28bcbeb1c87136004d3010160aa90`
dealt 500 SUI (setup, whale-transfer). LP pre-swaps 400 SUI →
232,840,091 micro-USDC (funding conversion; fee 1,000,000,000 MIST to
pre-existing LPs), then opens position
`0x7191dfd803255313388e04675e488a637e13c8fdabdc026122c368c754440b12`,
range **74280–74640** (straddles tick 74467), liquidity
**600,000,000,000**, digest `4cj5EPRLvH7dhtLjedvRXAzwkYqstw3yfcG3dVs5rtC6`;
pool liquidity rose by exactly Lp to 16259822684928791 (in-range).
Paid 124,556,973 micro-USDC + SUI leg (balance change
−231,610,350,975 MIST incl. gas). PositionInfo baseline:
`fee_growth_inside_a 444928094964760`, `fee_growth_inside_b
772354115990522427`, `fee_owned_a/b 0`, reward `growth_inside`
289048881080376865 (CETUS) / 256035837632649738 (SUI), `amount_owned 0`.

Trader swaps (own flow = manufactured; no organic-volume claim):
1. b2a 300,000,001,337 MIST in → 174,629,887 micro-USDC,
   digest `GnovM1umfM8da1qANJyCgYLZij3wikfzYruoX7J7mrt2`, steps 1.
2. a2b 150,000,001 micro-USDC in → 256,401,036,612 MIST,
   digest `4U9jQHiqumuN1WeYQDNRZ4sVdsGyoquDAmWXgqNGhihm`, steps 1.
Tick stayed 74467, pool liquidity unchanged — range never crossed, so
Δinside must equal Δglobal exactly (asserted).

## Fees — exact (all asserted in-script)
Per swap, with non-divisible inputs so rounding direction is measured:
`fee_amount = ceil(amount_in · 2500 / 1_000_000)`,
`protocol cut = ceil(fee_amount · 2000 / 10_000)` (Δ`fee_protocol_coin_*`),
`Δfee_growth_global = floor((fee − protocol) · 2^64 / L_active)`:

| Swap | amount_in | fee | protocol | LP fee | Δgrowth |
|---|---|---|---|---|---|
| b2a (SUI) | 300,000,001,337 | 750,000,004 | 150,000,001 | 600,000,003 | 680,699,089,653 |
| a2b (USDC) | 150,000,001 | 375,001 | 75,001 | 300,000 | 340,349,543 |

Predicted collect `= fee_owned_baseline + floor(Lp · Δglobal / 2^64)`:
A = **11 micro-USDC**, B = **22,140 MIST**. `collect_fee`
(digest `6JdN964RkauKqJdi7x44evxoZFh39unPxXSUPog5PyLb`) paid exactly
that — `CollectFeeEvent{amount_a:"11", amount_b:"22140"}`, USDC balance
delta +11, SUI delta + net gas (2,412,195) = 22,140. PositionInfo
after: `fee_growth_inside_a 444928435314303`,
`fee_growth_inside_b 772354796689612080` (deltas exactly Δglobal A/B),
`fee_owned_a/b` reset to 0. Pre-collect PositionInfo still showed the
baseline snapshot/`fee_owned 0` (owed crystallizes only on collect).

## Rewards — exact (warp +86400s, both rewarders active)
Clock advanced exactly 86,400,000 ms; rewarder `last_updated_time`
1797132050 → 1797218450 (dt = 86,400s exactly, no growth between open
and warp). Per rewarder, asserted:
`Δgrowth_global = floor(emissions_per_second · dt / L_active)`,
`Δgrowth_inside = Δgrowth_global` since open, and collected
`= amount_owned_baseline + floor(Lp · Δgrowth_inside / 2^64)`:

| Reward | Δgrowth_global | collected (exact) |
|---|---|---|
| CETUS | 2,268,996,954,168,241 | **73,801,542** units |
| SUI | 1,981,968,839,465,958 | **64,465,647 MIST** |

`collect_reward` ×2 in one tx
(digest `8f69e9nE4BkbLAcYbLHPun2XFHWC4n9CQ1UHZVdDQ9NQ`): CETUS balance
delta +73,801,542; SUI delta + net gas (2,428,184) = 64,465,647.
Vault balances (dynamic-field read by TypeName) fell by exactly the
collected amounts: CETUS 6,411,082,325,656,118 → 6,411,082,251,854,576;
SUI 143,101,090,136,198 → 143,101,025,670,551. `amount_owned` reset 0.
Then remove (digest `UhRqHzXtPWrQ8poFWnw1PMvYrHrNuAvkztHhBNZU7Fx`,
returned 124,556,049 micro-USDC + SUI; pool liquidity back to exactly
16259222684928791) and close
(`6pG35Yt9WUuZZh64qjSNdUsDGmF8YbMWCEHLvyrH6Aqh`).

## Stamp (verbatim) — RED is the warp cap, read the reasons
```
STAMP 🔴 RED — payout path only — privileged exploit steps, not proven permissionless; phase provenance: 1 transition(s), 0 flip-flop(s); setup-dependent evidence: 2 setup cheatcode(s), 2 setup execution(s) (separated from exploit evidence)
  - exploit-phase warp — the clock was moved mid-exploit — timing is not proven reachable on mainnet (warp +86400s digest=BPgSzsecAoDmcRSkLus6SBgnWUUMrvDSwFoYQiMiHQBd timestampMs=1797218450596 checkpoint=355373133)
  - setup-phase deal — setup deal was a real whale-funded transfer (funds real, sender consent manufactured by impersonation) — amounts may differ from what an attacker can obtain (deal 800000000000 MIST 0x4eee676f84c12c493d0bb0c5156858d5a55b2f4c4484a27d8ab9e732447ce003 -> 0x68ecaef00d04109b10e249...) (×2)
```
Truthful caps: setup deals (YELLOW-grade) + mid-sequence warp
(RED-grade under current stamp rules; phase-flipping the warp to
"setup" was measured and does not launder it — "setup-labelled warp
after exploit steps began"). Every Cetus call itself was a
permissionless entry by a fresh ephemeral actor (execution tiers:
fresh-attacker-controlled ×6, permissionless-entry ×2; zero
impersonated exploit steps). The RED summary line is stamp boilerplate
for the warp, not a finding that the LP path needs privilege.

## Proven / not proven
Proven (fence CLOSED): at the pinned mainnet state, an in-range Cetus
CLMM position accrues swap fees and rewarder emissions on fork, and
`collect_fee`/`collect_reward` pay exactly
`owned_baseline + floor(Lp · Δgrowth_inside / 2^64)` with
Δinside = Δglobal, per-swap growth
`floor((ceil-fee − ceil-protocol-cut) · 2^64 / L)`, and warp-window
reward growth `floor(emissions · dt / L)` — all re-derived from
on-fork Pool/PositionInfo/vault reads, 58/58 checks.
Not proven / wording limits: organic fee flow or LP profitability
(trader flow and capital are manufactured; the LP paid its own trader's
fees minus protocol cut and gas); a real day of emissions (warp proves
86400s of emission *at pin state* — emissions, vault solvency, pool
liquidity and tick staying in-range over a real day are not proven);
tick-crossing/multi-step swaps, out-of-range accrual (zero by design,
not exercised), partial collects, points accrual, aggregator/partner
routes; mainnet submission (fork only, by design). Never claim GREEN,
"permissionless timing", or economics from this proof.
