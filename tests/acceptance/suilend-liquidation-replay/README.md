# SuiForge vs real Suilend — liquidation execution (event-capture replay)
By SuiZero. Locally forked Sui mainnet state; exact state/execution, not
network/time/randomness/economics. Only mainnet GREEN; setup caps YELLOW.
Pin 355312040 (epoch 1339), one before real liquidation
69yy7WkcocA1uHbaBLs3pFFN6VC8Vt9BkHWZG2edsdYn (2026-12-12T23:12:39Z,
checkpoint 355312041). Exact PTB reconstructed from GraphQL
transactionJson (Pyth VAA update, 7x refresh_reserve_price_pro_compatible,
refresh_obligation, AUSD flashloan, liquidate repay AUSD reserve5 /
withdraw WAL reserve28, redeem, swaps, flashloan return) and executed
as fresh signed ephemeral. Manufactured: setup impersonated 1 SUI gas
transfer from seeded sender coin (address enumeration aged out at this
~3.4h-old pin; shared/object seeding still worked).
Result: SUCCESS digest CLfz5ty6pcs7twz6fdHggRdFaEqEKdef7ftgA6SD24Q2,
event TYPE sequence identical to mainnet 22/22 incl. LiquidateEvent
(fork capture records event types + balanceChanges, not payloads;
repay_amount 13,732,530 AUSD, withdraw_amount 720,468,148,048 WAL,
protocol fee 20,229,127,268, liquidator bonus 23,679,580,411 are the
mainnet source event values in suilend-liq-events.json). AUSD +435,467 to
0x2c3f65a4... exact match with mainnet; user SUI -789,036 gas
(mainnet -14,084,113, gas differs). Stamp YELLOW.
Run: DATA_DIR=.data-x node replay-suilend-liquidation.mjs
