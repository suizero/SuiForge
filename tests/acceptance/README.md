# Acceptance scaffolds

Guarded, opt-in fork tests against real protocols. They are excluded
from default test discovery and only run when explicitly targeted with
`SUIFORGE_E2E=1` set, a running fork, and the seeds the scaffold names.

Without the env guard a scaffold throws SKIP — a skip is never a pass.

## Wave 11 exploit reproduction + security evidence proofs (2026-12-12, By SuiZero)

Real-fork proof demos for the 0.1.5 `suiforge/exploit` + `suiforge/evidence`
surface, executed against locally forked Sui mainnet state. Exact state,
exact execution — not exact network, time, randomness, or economics.
Manufactured setup caps every stamp at YELLOW; only mainnet can stamp GREEN.

| Proof | Pin | Stamp | Result |
|---|---|---|---|
| [wave11-exploit-evidence](wave11-exploit-evidence/) | 355050000 | YELLOW | Liquidation boundary bracket 2.999/3.000 SUI exact; PTB fuzz 24 iters 0 counterexamples; invariants 10 checks 0 findings; ownership 7 shared objects; contention ordering-sensitive; scenario replay byte-identical; evidence bundle verify exit 0 / tampered exit 1 |
| [wave11-flash-loan-scallop](wave11-flash-loan-scallop/) | 355050000 | YELLOW | Real Scallop flash loan 10 SUI exact, fee 0 MIST at pin read in-PTB, under-repay by 1 MIST aborts 1283; bundle verify exit 0 / tampered exit 1 |
| [wave11-liquidation-boundary](wave11-liquidation-boundary/) | 355072900 | RED run / YELLOW evidence | Cross-asset position creation proven; liquidation execution FENCED (1606 healthy / 1502 stale-price; founder-accepted for 0.1.5, documented not faked) |

> **Honest status (2026-12-13, 0.1.6 audit):** the three committed
> wave11 evidence bundles currently **fail `suiforge verify`** under
> the stricter 0.1.6 recompute (transactions/stamp mismatch). This is
> pre-existing — they fail at the pre-audit baseline too — not a
> 0.1.6 regression, and the "bundle verify exit 0" results above are
> the historical results at proof time, not current verify status.
> The bundles are historical artifacts: do **not** re-seal them
> (re-sealing would launder evidence). Regenerating verifiable
> bundles requires rerunning the proofs at fresh pins — the original
> pins have aged out of the upstream consistent range — and
> committing the newly produced bundles. Until then the scheduled
> acceptance re-verification job correctly stays red.

## Wave 12 fence-closure proofs (2026-12-13, By SuiZero)

Executed against locally forked Sui mainnet state. Exact state/execution
— not network, time, randomness, or economics. Only mainnet stamps
GREEN; manufactured setup caps YELLOW, warp caps RED. Pins age out:
address enumeration leaves the upstream consistent range after
~1.0-1.1 h (measured, docs/limitations.md §17), so reruns re-pin fresh
(replay proofs re-capture a newer liquidation the same way).

| Proof | Pin | Stamp | Result | Fence |
|---|---|---|---|---|
| [navi-oracle-prologue](navi-oracle-prologue/) | 355364973 | YELLOW | Control borrow without prologue abort 1502; with replicated oracle_pro prologue borrow 4,300,000 USDC exact; liquidate-healthy abort 1606 | closed (was: frozen oracle) |
| [navi-liquidation-replay](navi-liquidation-replay/) | 355353188 | YELLOW | Real liquidation PTB replayed one checkpoint before mainnet tx; event type sequence identical 14/14 incl. LiquidationEvent (payloads are source-event values, not fork-captured) | closed via event-capture |
| [suilend-liquidation-replay](suilend-liquidation-replay/) | 355312040 | YELLOW | Real liquidation PTB replayed; event type sequence identical 22/22 incl. LiquidateEvent; AUSD +435,467 exact vs mainnet (gas differs) | closed via event-capture |
| [suilend-interest-boundary](suilend-interest-boundary/) | 355365715 | RED (warp) | Boundary lastSafe 2,033,202 / firstAbort 2,039,062; 30d warp interest 4,877 on 1,000,000 USDC vs ~592bps on-chain rate model | closed |
| [deepbook-market](deepbook-market/) | 355362744 | YELLOW | Market order exact @584200; DEEP fee 12,329 is_deep=true; self-match options 0/1/2 exact (option 1 abort 8); swap vs real book exact | closed |
| [aftermath-lp](aftermath-lp/) | 355364529 | YELLOW | LP deposit 838,748,952 exact, half withdraw exact; 4-asset swap 57,464 exact; 5-stable swap 291,635 -> 291,619 exact | closed |

## Wave 12B fence-closure proofs (2026-12-13, By SuiZero)

| Proof | Pin | Stamp | Result | Fence |
|---|---|---|---|---|
| [scallop-borrow](scallop-borrow/) | 355371567 | YELLOW | Control borrow abort 1025; with replicated xOracle refresh prologue borrow 1 USDC / 1,000,000 micro-USDC (fee 2,999, net +997,001 micro-USDC), repay + withdraw exact | closed (Pyth VAA leg not executed on fork) |
| [cetus-lp-fees](cetus-lp-fees/) | 355373125 | RED (warp) | Fee accrual exact (11 micro-USDC + 22,140 MIST); reward accrual exact after 86400s warp (CETUS 73,801,542 + SUI 64,465,647); 58/58 checks | closed (manufactured flow; real-day emissions unproven) |
| [aggregator-multihop](aggregator-multihop/) | 355371922 | YELLOW | 2-hop 1 SUI -> 933,913,031 vSUI -> 584,505,482 BUCK exact vs live quote; exit-13 explained (Node unsettled-await drain), not reproduced under stale/large/aged conditions | closed (multi-DEX/at-size unproven) |

Still open: Haedal ticket redemption — claim is dual-gated on
`ctx.epoch()` and `ctx.epoch_timestamp_ms()` (abort 6, verified from
v9 bytecode); SuiForge warp moves the Clock only and pinned sui-fork
exposes no epoch advance, so fork-minted tickets cannot mature.
Closure needs an epoch cheatcode or a founder-approved matured-ticket
redemption run (impersonated owner, RED).
