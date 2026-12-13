# SuiForge vs real Navi — oracle prologue replication (fresh pin)
By SuiZero. Locally forked Sui mainnet state; exact state/execution.
Only mainnet GREEN; deal + validator-read cap YELLOW.
Prologue from real tx DMHvcfMH5EvtD8k7MqVdF6fZpCTGiv2KR6iFjBQTH83L
(2026-12-13T02:26:49Z, checkpoint 355359817): commands 13/14
oracle_pro::update_single_price_v3 (0xaadae801...39b5) args (0x6,
OracleConfig 0x1afe1cb8..., PriceOracle 0x1568865e..., SupraHolder
0xaa0315f0..., Pyth PriceInfoObject, Switchboard 0x1fa7566f..., feed).
Pin 355364973 epoch 1340. Deposit 10 SUI delta -10,011,395,700.
CONTROL borrow 1 USDC without prologue: abort 1502
calculator::calculate_value invalid_price (frozen oracle).
With SUI+USDC prologue: borrow 4,400,000 abort 1600 execute_borrow
(health, oracle-clean); borrow 4,300,000 SUCCESS exact +4,300,000 USDC,
PriceUpdated x2/BorrowEvent. Liquidate healthy with prologue: abort
1606 execute_liquidate (oracle-clean). Withdraw 1 SUI abort 1600
health. Stamp YELLOW.
Run: PIN=<fresh> DATA_DIR=.data-x node navi-prologue.mjs
