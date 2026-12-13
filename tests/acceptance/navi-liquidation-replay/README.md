# SuiForge vs real Navi — liquidation execution (event-capture replay)
By SuiZero. Locally forked Sui mainnet state. Exact state/execution — not
network/time/randomness/economics. Only mainnet GREEN; manufactured setup
caps YELLOW. Acceptance proofs untouched; nothing pushed.
Pin 355353188 (epoch 1340), one checkpoint before real mainnet liquidation
6iiw2m6VFoEj7s4Z4oLCi23cCTkcFYtmqryTshNoYfkY (2026-12-13T02:00:01Z,
checkpoint 355353189; GraphQL transactionJson in navi-liq-tx.json).
Exact PTB reconstructed (40 commands: Pyth VAA update, 4x
oracle_pro::update_single_price_v3 prologue, Cetus swap, liquidation
CERT collateral asset5 / USDC debt asset10, swaps out) and executed as a
fresh signed ephemeral. Only manufactured steps: setup-phase impersonated
transfer of 1 SUI gas from a seeded sender coin object (sender address
enumeration at fresh pin times out boot; coin seeded by id), and the
2-MIST funds-withdrawal input substituted with splitCoins(tx.gas,2).
Result: SUCCESS digest Bf9tfc8QH2e3awX7U17MbCjgHYeRo7jaNtHreq5JX5Bx,
event TYPE sequence identical to mainnet 14/14 incl. LiquidationEvent
(fork capture records event types + balanceChanges, not event payloads;
collateral_amount 2,670,693 CERT, treasury 157,813, debt_amount 1,410
USDC are the mainnet source event values in navi-liq-events.json). Fork balanceChanges: user -3,031,490 MIST,
original sender +261,657 MIST (PTB hardcodes sender as transfer target);
mainnet sender net was -2,820,761 MIST (gas price/budget differ).
Stamp YELLOW (setup impersonate, exploit validator-read 0x5).
Run: DATA_DIR=.data-x node replay-navi-liquidation.mjs (needs suiforge +
@mysten/sui in node_modules, sui-fork engine; pin ages out of archive).
Note: captured output's VERDICT line says "no LiquidateEvent" — script
string bug (Navi event is LiquidationEvent, present in events list);
fixed in script, output kept as captured.
