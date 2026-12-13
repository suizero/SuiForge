# Protocol-level fidelity — real protocol proofs

SuiForge executes transactions against a **locally forked Sui mainnet
state**. This page records the protocol-level evidence for that claim:
real transactions against real deployed protocol objects, not
framework objects only. Benign own-funds runs; acceptance folders
under `tests/acceptance/` carry the PoC, config, and full output.

## The proof (Wave 7, 2026-12-11)

- **Pool:** Cetus CLMM USDC/SUI
  `0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab`
  (tick_spacing 10, fee_rate 500 = 0.05%), discovered via the Cetus
  stats API and verified on-chain via Sui GraphQL (type, shared owner,
  version/digest at the pin).
- **Package:** Cetus CLMM v16
  `0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd`
  (types originate at `0x1eabed72…`; calling the original package fails
  Cetus's package-version check against GlobalConfig `package_version`
  16 — resolve the latest package version, e.g. via GraphQL
  `packageVersionsAfter`).
- **Config / partner:** GlobalConfig `0xdaa46292…`, Partner
  `0x639b5e43…` ("aggregator-default"), seeded as shared objects.
- **Pin:** mainnet checkpoint 354855174, epoch 1338.
- **Independent state verification:** pool version/digest and Clock
  `0x6` version/digest on the fork matched GraphQL
  `object(atCheckpoint: 354855174)` exactly before any transaction.
- **Swap 1 (exploit phase):** `pool::flash_swap` + `repay_flash_swap`,
  1 SUI → **0.576783 USDC**
  (digest `AFfDEa59t1qwTLN5n3edVQRZdbczKkVA92gguYZJdNh5`).
  Reference: pool sqrt-price implied **0.577072 USDC/SUI**; executed
  within 0.05% (0.05% pool fee + price impact). Pool deltas exact:
  coin_a −576,783, coin_b +1,000,000,000, sqrt price moved, pool
  version +1.
- **Swap 2 (second tx, modified pool):** 0.288391 USDC → SUI
  (digest `9PLA3PWQNMssmLPpoqVB9DbYsv9nbxbkdVX9nPi8465U`); pool
  coin_a +288,391, version +1 again — multi-transaction persistence at
  protocol level.
- **Stamp:** 🟡 YELLOW (setup deal only), 2 exploit-phase executions
  counted with digests.

Reproduce: `examples/cetus-swap.fork.js` (seed whale + pool/config/
partner/Clock in `suiforge.toml`), or the gated e2e
`test/wave7-cetus.test.mjs`
(`SUIFORGE_E2E=1 SUIFORGE_ENGINE=/path/to/sui-fork node --test test/wave7-cetus.test.mjs`).

## What this proves / does not prove

Proves: deployed protocol Move code executes against byte-identical
pool/config state at a pinned checkpoint, with exact balance and
pool-state deltas, across multiple transactions, with cheatcodes
confined to setup and stamped as such.

Does not prove: mainnet ordering/congestion or shared-object contention
(N1), amounts at any later checkpoint, or that a strategy profitable
on the fork is profitable on mainnet.

## Acceptance proofs (2026-12-11, all PASS)

| Protocol | Pin | Proven exactly | Fence |
|---|---|---|---|
| Navi (`navi`, `navi-withdraw`, `navi-oracle-prologue`, `navi-liquidation-replay`) | 354854233 / 354861165 / 355364973 / 355353188 | deposit x2; deposit/withdraw/borrow/repay; dry-run exact match; oracle prologue replicated (control abort 1502, borrow 4,300,000 USDC exact, liquidate-healthy 1606); real liquidation PTB replay, event type sequence 14/14 | liquidation payload amounts are mainnet source-event values (fork capture: types + balanceChanges); gas differs |
| Cetus CLMM LP (`cetus-lp`, `cetus-lp-fees`) | 354861484 / 355373125 | position NFT lifecycle, 1-unit rounding; fee accrual exact (11 micro-USDC + 22,140 MIST collected = floor(Lp*dGrowth/2^64)); reward accrual exact after 86400s warp (CETUS 73,801,542 + SUI 64,465,647, RED warp) | organic flow/profitability, real-day emissions, tick-crossing/out-of-range unproven |
| DeepBook (`deepbook-fill`, `deepbook-market`) | 354860595 / 355362744 | crossing partial fill, taker fee 144; market order exact @584200, DEEP fee 12,329 is_deep, self-match 0/1/2 exact (1 = abort 8), swap vs real book exact | post-only/flash-loan/governance unproven |
| Haedal (`haedal`) | 354859925 | stake, instant + delayed unstake, rate 1 haSUI = 1.085013340 SUI; claim dual gate per Wave 12B bytecode read (ctx.epoch + ctx.epoch_timestamp_ms, abort 6; amount fixed at request, no holder reward accrual; bytecode evidence not filed as artifact) | ticket redemption unproven: warp moves Clock only, fork-minted tickets cannot mature (no epoch advance in pinned sui-fork); matured-ticket redemption run pending founder approval |
| Scallop (`scallop`, `scallop-borrow`) | 354859942 / 355371567 | deposit/withdraw roundtrip; borrow success with replicated xOracle refresh prologue (control abort 1025; borrow 1 USDC (1,000,000 micro-USDC, fee 2,999, net +997,001 micro-USDC); repay + withdraw exact, YELLOW) | Pyth VAA leg not executed on fork (PriceInfoObjects fresh at pin); interest-over-time/liquidation unproven |
| Suilend (`suilend`, `suilend-liquidation-replay`, `suilend-interest-boundary`) | 354861236 / 355312040 / 355365715 | obligation deposit/borrow/repay/withdraw; real liquidation PTB replay, event type sequence 22/22, AUSD +435,467 exact; boundary 2,033,202/2,039,062; 30d-warp interest 4,877 on 1M USDC vs ~592bps model (RED warp) | liquidation payloads are source-event values; gas differs |
| Aftermath (`aftermath`, `aftermath-lp`) | 354860400 / 355364529 | 20/80 swap both ways fee split exact; LP deposit 838,748,952 + half withdraw exact; 4-asset swap 57,464 exact; 5-stable 291,635 -> 291,619 exact | router/aggregator, deposit_1_coin imbalance pricing unproven |
| Cetus aggregator (`aggregator`, `aggregator-multihop`) | 354860000 / 355371922 | partner route x2 exact; multi-hop 1 SUI -> 933,913,031 vSUI -> 584,505,482 BUCK exact vs live quote (YELLOW); exit-13 explained as Node unsettled-top-level-await drain, not reproduced under stale/513-command/aged-pin conditions (named errors) | multi-DEX/at-size/FlowX unproven; SDK scripts need keepalive pattern; post-start engine death not yet named EngineDiedError |

Stamp note: Navi/Haedal/Suilend canonical paths pass `0x5`
SuiSystemState permissionlessly. Those runs stamped RED under the
pre-0.1.1 rule (verbatim in their READMEs); 0.1.1 grades
exploit-phase `validator-read` YELLOW with the fictional-validator
caveat, so the same benign sequences now stamp YELLOW (setup deal +
0x5 read), never GREEN.

## Coverage matrix (Wave 10 audit)

Three evidence tiers — do not conflate them. **Acceptance** =
live-fork execution against real deployed objects at a pin
(`tests/acceptance/`, opt-in, excluded from default discovery).
**Example** = runnable fork script (`examples/`), same live tier
when run, not a recorded proof. **Offline mock** =
`test/wave10-protocol-mocks.test.mjs`: synthetic protocol-shaped
data through PTB provenance extraction, fidelity detection, stamp
grading, report rendering, and assertion helpers. Mock coverage
proves SuiForge handles the *shape*; it is not protocol evidence.

| Behaviour | Acceptance (live) | Example | Offline mock | Gap |
|---|---|---|---|---|
| Status / advance / pin | — | `basic.fork.js` | — | — |
| Impersonate / deal / warp | setup legs of proofs | `impersonate-warp.fork.js` | stamp sweep (Wave 10) | — |
| Move publish + call vs Clock | — | `move-counter/` | — | upgrade-on-fork live proof is gated e2e, not acceptance |
| CLMM swap (flash + repay) | Cetus (Wave 7 proof above) | `cetus-swap.fork.js` | aggregator hop targets | tick-crossing at size unproven |
| CLMM LP lifecycle | `cetus-lp` lifecycle; `cetus-lp-fees` fee+reward accrual exact (RED warp) | — | position NFT create/mutate/delete, fee-collect event/balances | organic flow/real-day emissions unproven |
| Aggregator route | `aggregator` partner route x2; `aggregator-multihop` 2-hop exact | — | multi-hop PTB targets, slippage-abort step counting | multi-DEX/at-size live route unproven |
| Orderbook place/cancel | DeepBook (see fidelity.md) | — | place/cancel targets, balance-manager input | — |
| Orderbook fill | `deepbook-fill` crossing partial fill | — | partial-fill balance changes, `OrderFilled`, self-match abort shape | post-only/flash-loan live unproven (market/swap/DEEP/self-match: deepbook-market) |
| Lending deposit/withdraw/borrow/repay | `navi`, `navi-withdraw`, `scallop` (deposit/withdraw), `suilend` obligation | — | validator-read YELLOW grading, stale-oracle abort shape | Scallop interest-over-time/liquidation unproven (borrow success: scallop-borrow) |
| LST stake/unstake | `haedal` stake, instant + delayed unstake | — | 0x5 stake YELLOW, epoch-fence RED | ticket redemption unproven (dual epoch gate; no epoch advance in pinned engine) |
| Weighted AMM swap | `aftermath` 20/80 both ways; `aftermath-lp` LP + 4-asset + 5-stable | — | — | router/aggregator unproven |
| Regulated coin / DenyList | — | — | 0x403 grading YELLOW | live regulated-coin path unproven |
| Bridge-dependent path | — | — | 0x9 grading RED (stamp tests) | by design: fork bridge committee is fictional (N11) |

Report/stamp provenance consistency across these shapes (CLI stamp
vs regenerated stamp, fabrication attempts) is covered by
`test/wave10-provenance-consistency.test.mjs` (SFR-10).
